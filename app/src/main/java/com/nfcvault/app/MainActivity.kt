package com.nfcvault.app

import android.webkit.ConsoleMessage
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import androidx.appcompat.app.AlertDialog
import android.webkit.WebViewDatabase
import android.view.autofill.AutofillValue
import android.view.autofill.AutofillManager
import android.view.ViewStructure
import android.util.SparseArray
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ExecutorService
import java.io.ByteArrayOutputStream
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
import android.view.WindowManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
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
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import android.util.Base64
import androidx.core.content.ContextCompat
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import org.json.JSONArray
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
    private val lockTimeoutSurfaceRefreshRunnable = Runnable {
        WalletWidgetProvider.requestUpdate(applicationContext)
        NfcQuickTileService.requestTileRefresh(applicationContext)
    }
    @Volatile private var pendingImageTarget: String = "create"
    @Volatile private var isPickingExternal: Boolean = false
    private val bgRootRestoreRunning = AtomicBoolean(false)
    private var archivePass: CharArray? = null
    @Volatile private var pendingMfdExportBytes: ByteArray? = null
    @Volatile private var pendingNtagBinExportBytes: ByteArray? = null
    @Volatile private var pendingCsvExportText: String? = null

    private val m1DictImportLauncher =
        registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            isPickingExternal = false
            if (uri == null) return@registerForActivityResult
            executeSafe(bgExecutor, "bg") {
                val payload = try {
                    val raw = contentResolver.openInputStream(uri)?.use { stream ->
                        val out = ByteArrayOutputStream()
                        val buf = ByteArray(8192)
                        val maxBytes = 512 * 1024
                        var total = 0
                        while (total < maxBytes) {
                            val toRead = minOf(buf.size, maxBytes - total)
                            val n = stream.read(buf, 0, toRead)
                            if (n < 0) break
                            if (n > 0) {
                                out.write(buf, 0, n)
                                total += n
                            }
                        }
                        out.toString(Charsets.UTF_8.name())
                    } ?: ""
                    val imported = mutableListOf<String>()
                    for (line in raw.lineSequence()) {
                        val stripped = line.substringBefore("#").substringBefore("//").trim()
                        if (stripped.isEmpty()) continue
                        for (tok in stripped.split(Regex("""[\s,;]+"""))) {
                            val clean = tok.replace(Regex("[^0-9a-fA-F]"), "").uppercase()
                            if (clean.length == 12) imported.add(clean)
                        }
                    }
                    if (imported.isEmpty()) {
                        JSONObject().put("ok", false).put("message", "文件中未找到有效的 12 位十六进制 M1 密钥")
                    } else {
                        val merged = (store.getM1CustomKeysList() + imported).distinct()
                        store.setM1CustomKeys(merged, store.isM1UseDefaultKeys())
                        JSONObject()
                            .put("ok", true)
                            .put("added", imported.distinct().size)
                            .put("total", merged.size)
                            .put("keys", JSONArray(merged))
                            .put("message", "已导入 ${imported.distinct().size} 条密钥（当前自定义库共 ${merged.size} 条）")
                    }
                } catch (e: Exception) {
                    JSONObject().put("ok", false).put("message", "读取密钥字典失败：${e.message ?: "格式异常"}")
                }
                dispatchEvent("onM1KeyDictFile", payload.toString())
            }
        }

    private val m1DictExportLauncher =
        registerForActivityResult(ActivityResultContracts.CreateDocument("text/plain")) { uri ->
            isPickingExternal = false
            if (uri == null) return@registerForActivityResult
            executeSafe(bgExecutor, "bg") {
                val payload = try {
                    val keys = store.getM1CustomKeysList()
                    val text = buildString {
                        append("# NFCVault X MIFARE Classic Custom Key Dictionary\n")
                        for (k in keys) append(k).append("\n")
                    }
                    contentResolver.openOutputStream(uri)?.use { it.write(text.toByteArray(Charsets.UTF_8)) }
                    JSONObject().put("ok", true).put("exported", true).put("message", "已导出 ${keys.size} 条自定义密钥")
                } catch (e: Exception) {
                    JSONObject().put("ok", false).put("message", "导出密钥字典失败：${e.message ?: "写入异常"}")
                }
                dispatchEvent("onM1KeyDictFile", payload.toString())
            }
        }
    @Volatile private var pendingShortcutPayload: String? = null

    private val bgExecutor = Executors.newSingleThreadExecutor()
    private val nfcExecutor = Executors.newSingleThreadExecutor()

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
            executeSafe(bgExecutor, "bg") {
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
            executeSafe(bgExecutor, "bg") {
                val payload = try {
                    JSONObject().put("code", QrReader.read(contentResolver, uri))
                } catch (_: Exception) {
                    JSONObject().put("error", "未识别到卡片分享码，请选择清晰的二维码图片")
                }
                dispatchEvent("onQrImage", payload.toString())
            }
        }

    private val qrScanLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            isPickingExternal = false
            when (result.resultCode) {
                RESULT_OK -> {
                    val code = result.data?.getStringExtra(QrScanActivity.EXTRA_QR_CODE).orEmpty()
                    if (code.isNotEmpty()) {
                        dispatchEvent("onQrImage", JSONObject().put("code", code).toString())
                    }
                }
                QrScanActivity.RESULT_PICK_GALLERY -> {
                    launchQrImagePicker()
                }
            }
        }

    private val cameraPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (granted) {
                startQrScanActivityInternal()
            } else {
                isPickingExternal = false
                dispatchEvent(
                    "onQrImage",
                    JSONObject().put("error", "未授予相机权限，可在系统设置开启或改用相册选图").toString()
                )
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

    private val mfdExportLauncher =
        registerForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
            isPickingExternal = false
            val bytes = pendingMfdExportBytes
            pendingMfdExportBytes = null
            if (uri == null || bytes == null) {
                dispatchEvent("onMfdFile", JSONObject().put("cancel", true).toString())
                return@registerForActivityResult
            }
            executeSafe(bgExecutor, "bg") {
                val res = try {
                    contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                        ?: throw IOException("无法打开写入流")
                    JSONObject().put("ok", true).put("action", "export").put("size", bytes.size)
                        .put("message", "已导出标准 M1 Dump（${bytes.size} B）")
                } catch (e: Exception) {
                    JSONObject().put("ok", false).put("action", "export")
                        .put("message", "导出 .mfd 失败：${e.message ?: "存储写入异常"}")
                }
                dispatchEvent("onMfdFile", res.toString())
            }
        }

    private val mfdImportLauncher =
        registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            isPickingExternal = false
            if (uri == null) {
                dispatchEvent("onMfdFile", JSONObject().put("cancel", true).toString())
                return@registerForActivityResult
            }
            executeSafe(bgExecutor, "bg") {
                val res = try {
                    val bytes = contentResolver.openInputStream(uri)?.use { input ->
                        val out = java.io.ByteArrayOutputStream()
                        val buf = ByteArray(1024)
                        var total = 0
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            total += n
                            if (total > 4096) {
                                throw IllegalArgumentException("文件体积超过 4096 B，非标准 M1 Dump（仅支持 1024B / 2048B / 4096B）")
                            }
                            out.write(buf, 0, n)
                        }
                        out.toByteArray()
                    } ?: throw IOException("无法读取文件")
                    if (bytes.size !in setOf(1024, 2048, 4096)) {
                        throw IllegalArgumentException("文件大小 ${bytes.size} B 非标准 M1 Dump（仅支持 1024B / 2048B / 4096B）")
                    }
                    val uidHex = NdefCodec.bytesToHex(bytes.copyOfRange(0, 4), ":")
                    JSONObject().apply {
                        put("ok", true)
                        put("action", "import")
                        put("size", bytes.size)
                        put("uid", uidHex)
                        put("dumpBase64", Base64.encodeToString(bytes, Base64.NO_WRAP))
                        put("message", "已导入 .mfd Dump（${bytes.size} B · UID $uidHex）")
                    }
                } catch (e: Exception) {
                    JSONObject().put("ok", false).put("action", "import")
                        .put("message", e.message ?: "导入 .mfd 失败")
                }
                dispatchEvent("onMfdFile", res.toString())
            }
        }

    private val ntagBinExportLauncher =
        registerForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
            isPickingExternal = false
            val bytes = pendingNtagBinExportBytes
            pendingNtagBinExportBytes = null
            if (uri == null || bytes == null) {
                dispatchEvent("onNtagBinFile", JSONObject().put("cancel", true).toString())
                return@registerForActivityResult
            }
            executeSafe(bgExecutor, "ntagBinExport") {
                val res = try {
                    contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                        ?: throw IOException("无法打开写入流")
                    JSONObject().put("ok", true).put("action", "export").put("size", bytes.size)
                        .put("message", "已导出 NTAG 内存转储（${bytes.size} B）")
                } catch (e: Exception) {
                    JSONObject().put("ok", false).put("action", "export")
                        .put("message", "导出 .bin 失败：${e.message ?: "存储写入异常"}")
                }
                dispatchEvent("onNtagBinFile", res.toString())
            }
        }

    private val ntagBinImportLauncher =
        registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            isPickingExternal = false
            if (uri == null) {
                dispatchEvent("onNtagBinFile", JSONObject().put("cancel", true).toString())
                return@registerForActivityResult
            }
            executeSafe(bgExecutor, "ntagBinImport") {
                val res = try {
                    val bytes = contentResolver.openInputStream(uri)?.use { input ->
                        val out = ByteArrayOutputStream()
                        val buf = ByteArray(1024)
                        var total = 0
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            total += n
                            if (total > 1024) {
                                throw IllegalArgumentException("文件超过 1024 B，非标准 NTAG/Ultralight 内存转储")
                            }
                            out.write(buf, 0, n)
                        }
                        out.toByteArray()
                    } ?: throw IOException("无法读取文件")
                    if (bytes.size < 16 || bytes.size % 4 != 0) {
                        throw IllegalArgumentException("文件大小 ${bytes.size} B 非 4 字节页对齐的 NTAG 转储")
                    }
                    val pages = bytes.size / 4
                    JSONObject().apply {
                        put("ok", true)
                        put("action", "import")
                        put("size", bytes.size)
                        put("pages", pages)
                        put("dumpBase64", Base64.encodeToString(bytes, Base64.NO_WRAP))
                        put("message", "已载入 NTAG .bin（${bytes.size} B · 共 $pages 页），点击「安全回写用户页」贴卡写入")
                    }
                } catch (e: Exception) {
                    JSONObject().put("ok", false).put("action", "import")
                        .put("message", e.message ?: "导入 .bin 失败")
                }
                dispatchEvent("onNtagBinFile", res.toString())
            }
        }

    private val serialCsvExportLauncher =
        registerForActivityResult(ActivityResultContracts.CreateDocument("text/csv")) { uri ->
            isPickingExternal = false
            val text = pendingCsvExportText
            pendingCsvExportText = null
            if (uri == null || text == null) {
                dispatchEvent("onSerialCsvFile", JSONObject().put("cancel", true).toString())
                return@registerForActivityResult
            }
            executeSafe(bgExecutor, "csvExport") {
                val res = try {
                    contentResolver.openOutputStream(uri)?.use { out ->
                        out.write(byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte()))
                        out.write(text.toByteArray(Charsets.UTF_8))
                    } ?: throw IOException("无法打开写入流")
                    JSONObject().put("ok", true).put("action", "export")
                        .put("message", "已导出批量写入清单 (.csv)")
                } catch (e: Exception) {
                    JSONObject().put("ok", false).put("action", "export")
                        .put("message", "导出 CSV 失败：${e.message ?: "存储写入异常"}")
                }
                dispatchEvent("onSerialCsvFile", res.toString())
            }
        }

    private val serialCsvImportLauncher =
        registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            isPickingExternal = false
            if (uri == null) {
                dispatchEvent("onSerialCsvFile", JSONObject().put("cancel", true).toString())
                return@registerForActivityResult
            }
            executeSafe(bgExecutor, "csvImport") {
                val res = try {
                    val raw = contentResolver.openInputStream(uri)?.use { stream ->
                        val out = ByteArrayOutputStream()
                        val buf = ByteArray(8192)
                        val maxBytes = 512 * 1024
                        var total = 0
                        while (total < maxBytes) {
                            val toRead = minOf(buf.size, maxBytes - total)
                            val n = stream.read(buf, 0, toRead)
                            if (n < 0) break
                            if (n > 0) {
                                out.write(buf, 0, n)
                                total += n
                            }
                        }
                        out.toString(Charsets.UTF_8.name())
                    } ?: throw IOException("无法读取 CSV 文件")
                    JSONObject().apply {
                        put("ok", true)
                        put("action", "import")
                        put("csvText", raw)
                        put("message", "已读取 CSV 文件")
                    }
                } catch (e: Exception) {
                    JSONObject().put("ok", false).put("action", "import")
                        .put("message", e.message ?: "导入 CSV 失败")
                }
                dispatchEvent("onSerialCsvFile", res.toString())
            }
        }

    companion object {
        private const val TAG = "MainActivity"
        private const val ASSET_HOST = "appassets.androidplatform.net"
        private const val ENTRY_URL = "https://$ASSET_HOST/assets/web/index.html"
        const val ACTION_CARD_SHORTCUT = "com.nfcvault.app.ACTION_CARD_SHORTCUT"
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
            if (store.getActiveHceCardId().isNotEmpty()) {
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
            else if (savedDark) Color.parseColor("#111113") else Color.parseColor("#F1F2F6")
        } catch (_: Exception) {
            if (savedDark) Color.parseColor("#111113") else Color.parseColor("#F1F2F6")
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
            hapticTick = ::hapticTick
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
            replayPendingLockedIntents()
        }
        WalletWidgetProvider.requestUpdate(applicationContext)
        NfcQuickTileService.requestTileRefresh(applicationContext)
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
            alpha = 1f
            setOnLongClickListener { view ->
                val hit = (view as? WebView)?.hitTestResult
                hit?.type != WebView.HitTestResult.EDIT_TEXT_TYPE
            }
        }
    }

    private fun scheduleLaunchVeilFallback(delayMs: Long) {
        mainHandler.removeCallbacksAndMessages(null)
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

    override fun onResume() {
        super.onResume()
        isPickingExternal = false
        mainHandler.removeCallbacks(lockTimeoutSurfaceRefreshRunnable)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try { getSystemService(AutofillManager::class.java)?.cancel() } catch (e: Exception) { Log.w(TAG, "AutofillManager.cancel failed", e) }
        }
        if (::webView.isInitialized) {
            webView.onResume()
            webView.resumeTimers()
        }
        if (uiFirstFrameReady || pageFinished) {
            commitWebViewVisible()
        } else {
            scheduleLaunchVeilFallback(240L)
        }
        enforceAppLock()
        nfcController.onResume()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            if (uiFirstFrameReady || pageFinished) {
                commitWebViewVisible()
            } else {
                scheduleLaunchVeilFallback(240L)
            }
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
        if (!isChangingConfigurations) {
            appLockManager.onAppBackgrounded()
            if (appLockManager.isEnabled()) {
                mainHandler.removeCallbacks(lockTimeoutSurfaceRefreshRunnable)
                mainHandler.postDelayed(lockTimeoutSurfaceRefreshRunnable, AppLockManager.LOCK_TIMEOUT_MS + 500L)
            }
            if (!isPickingExternal) {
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
        mainHandler.removeCallbacks(launchVeilFallbackRunnable)
        mainHandler.removeCallbacks(lockTimeoutSurfaceRefreshRunnable)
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

    internal fun handleThemeChanged(mode: String, isDark: Boolean, bgHex: String) {
        currentThemeMode = mode
        getSharedPreferences("nfcvault_launch", Context.MODE_PRIVATE).edit()
            .putBoolean("last_dark", isDark)
            .apply {
                if (bgHex.startsWith("#")) putString("last_bg", bgHex)
            }
            .apply()
        runOnUiThread {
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
        executeSafe(nfcExecutor, "nfc") { hapticTick(heavy) }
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

    internal fun launchM1DictImport() {
        isPickingExternal = true
        runOnUiThread {
            try {
                m1DictImportLauncher.launch(arrayOf("*/*"))
            } catch (_: Exception) {
                isPickingExternal = false
                dispatchEvent("onM1KeyDictFile", JSONObject().put("ok", false).put("message", "无法打开文件选择器").toString())
            }
        }
    }

    internal fun launchM1DictExport() {
        isPickingExternal = true
        runOnUiThread {
            try {
                m1DictExportLauncher.launch("nfcvault-m1-keys.dic")
            } catch (_: Exception) {
                isPickingExternal = false
                dispatchEvent("onM1KeyDictFile", JSONObject().put("ok", false).put("message", "无法打开文件保存器").toString())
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

    internal fun launchQrScanner() {
        runOnUiThread {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                startQrScanActivityInternal()
            } else {
                isPickingExternal = true
                try {
                    cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                } catch (_: Exception) {
                    isPickingExternal = false
                    dispatchEvent(
                        "onQrImage",
                        JSONObject().put("error", "无法请求相机权限，请改用相册选图").toString()
                    )
                }
            }
        }
    }

    private fun startQrScanActivityInternal() {
        isPickingExternal = true
        try {
            qrScanLauncher.launch(Intent(this, QrScanActivity::class.java))
        } catch (_: Exception) {
            isPickingExternal = false
            dispatchEvent(
                "onQrImage",
                JSONObject().put("error", "无法启动扫码页面，请改用相册选图").toString()
            )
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
                    val triggered = AutomationEngine.executeByCardId(this, store, autoCardId, bgExecutor) { res ->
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
                            JSONObject().put("ok", false).put("message", "未找到对应的组合任务卡片").toString()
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
        if (intent == null) return
        val dataUri = intent.data
        val isAutoDeepLink = intent.action == Intent.ACTION_VIEW &&
            dataUri != null &&
            dataUri.scheme.equals("nfcvault", ignoreCase = true) &&
            dataUri.host.equals("auto", ignoreCase = true)
        val isCardShortcut = intent.action == ACTION_CARD_SHORTCUT
        if (!isAutoDeepLink && !isCardShortcut) return
        if (appLockManager.needsUnlockOnResume()) {
            pendingLockedShortcutIntent = Intent(intent)
            return
        }
        if (isAutoDeepLink && dataUri != null) {
            val autoCardId = dataUri.lastPathSegment?.trim().orEmpty()
            if (autoCardId.isNotEmpty()) {
                promptExternalAutomationConfirm(autoCardId)
                return
            }
        }
        if (intent.action != ACTION_CARD_SHORTCUT) return
        val cardId = intent.getStringExtra(ShortcutTriggerActivity.EXTRA_CARD_ID)?.trim().orEmpty()
        val mode = intent.getStringExtra(ShortcutTriggerActivity.EXTRA_MODE)?.trim().orEmpty().ifEmpty { "trigger" }
        if (cardId.isEmpty()) return

        // Exported MainActivity NEVER executes ACTION_CARD_SHORTCUT without explicit user confirmation;
        // newly pinned shortcuts use the non-exported ShortcutTriggerActivity trampoline.
        promptExternalShortcutConfirm(cardId, mode)
    }

    private fun deliverPendingShortcut() {
        val payload = pendingShortcutPayload ?: return
        if (!::webView.isInitialized) return
        pendingShortcutPayload = null
        dispatchEvent("onShortcutAction", payload)
    }

    internal fun launchMfdExport(dumpBase64: String, fileName: String) {
        val bytes = try { Base64.decode(dumpBase64, Base64.DEFAULT) } catch (_: Exception) { null }
        if (bytes == null || bytes.isEmpty()) {
            dispatchEvent("onMfdFile", JSONObject().put("ok", false).put("message", "无有效 Dump 数据可导出").toString())
            return
        }
        runOnUiThread {
            pendingMfdExportBytes = bytes
            isPickingExternal = true
            try {
                mfdExportLauncher.launch(fileName.ifBlank { "mifare-${System.currentTimeMillis()}.mfd" })
            } catch (_: Exception) {
                isPickingExternal = false
                pendingMfdExportBytes = null
                dispatchEvent("onMfdFile", JSONObject().put("ok", false).put("message", "无法打开文件保存器").toString())
            }
        }
    }

    internal fun launchMfdImport() {
        runOnUiThread {
            isPickingExternal = true
            try {
                mfdImportLauncher.launch(arrayOf("*/*"))
            } catch (_: Exception) {
                isPickingExternal = false
                dispatchEvent("onMfdFile", JSONObject().put("ok", false).put("message", "无法打开文件选择器").toString())
            }
        }
    }

    internal fun launchNtagBinExport(dumpBase64: String, fileName: String) {
        val bytes = try { Base64.decode(dumpBase64, Base64.DEFAULT) } catch (_: Exception) { null }
        if (bytes == null || bytes.isEmpty()) {
            dispatchEvent("onNtagBinFile", JSONObject().put("ok", false).put("message", "暂无可导出的 NTAG 转储数据").toString())
            return
        }
        runOnUiThread {
            pendingNtagBinExportBytes = bytes
            isPickingExternal = true
            try {
                ntagBinExportLauncher.launch(fileName.ifBlank { "ntag-${System.currentTimeMillis()}.bin" })
            } catch (_: Exception) {
                isPickingExternal = false
                pendingNtagBinExportBytes = null
                dispatchEvent("onNtagBinFile", JSONObject().put("ok", false).put("message", "无法打开文件保存器").toString())
            }
        }
    }

    internal fun launchNtagBinImport() {
        runOnUiThread {
            isPickingExternal = true
            try {
                ntagBinImportLauncher.launch(arrayOf("*/*"))
            } catch (_: Exception) {
                isPickingExternal = false
                dispatchEvent("onNtagBinFile", JSONObject().put("ok", false).put("message", "无法打开文件选择器").toString())
            }
        }
    }

    internal fun launchSerialCsvExport(csvText: String, fileName: String) {
        if (csvText.isBlank()) {
            dispatchEvent("onSerialCsvFile", JSONObject().put("ok", false).put("message", "暂无可导出的清单条目").toString())
            return
        }
        runOnUiThread {
            pendingCsvExportText = csvText
            isPickingExternal = true
            try {
                serialCsvExportLauncher.launch(fileName.ifBlank { "nfcvault-batch-${System.currentTimeMillis()}.csv" })
            } catch (_: Exception) {
                isPickingExternal = false
                pendingCsvExportText = null
                dispatchEvent("onSerialCsvFile", JSONObject().put("ok", false).put("message", "无法打开文件保存器").toString())
            }
        }
    }

    internal fun launchSerialCsvImport() {
        runOnUiThread {
            isPickingExternal = true
            try {
                serialCsvImportLauncher.launch(arrayOf("text/*", "application/vnd.ms-excel", "*/*"))
            } catch (_: Exception) {
                isPickingExternal = false
                dispatchEvent("onSerialCsvFile", JSONObject().put("ok", false).put("message", "无法打开文件选择器").toString())
            }
        }
    }

    internal fun finishArchiveMerge(commit: Boolean) {
        if (!commit) {
            executeSafe(bgExecutor, "archive.discard") { archive.discard(VaultArchive.SOURCE_LOCAL) }
            return
        }
        runArchiveWork { JSONObject().put("merged", archive.merge(VaultArchive.SOURCE_LOCAL)) }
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
                if (exporting) {
                    val res = archive.export(uri, password)
                    JSONObject().put("exported", res.exported).put("skippedImages", res.skippedImages)
                }
                else archive.preview(uri, password)
            } finally {
                password.fill(' ')
            }
        }
    }

    private fun runArchiveWork(block: () -> JSONObject) {
        executeSafe(bgExecutor, "bg") {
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
            @Suppress("DEPRECATION")
            saveFormData = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        try {
            @Suppress("DEPRECATION")
            WebViewDatabase.getInstance(applicationContext).clearFormData()
        } catch (e: Exception) {
            Log.w(TAG, "clearFormData failed", e)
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
        val isDebugBuild = (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean {
                val loc = "${consoleMessage.sourceId()}:${consoleMessage.lineNumber()}"
                when (consoleMessage.messageLevel()) {
                    ConsoleMessage.MessageLevel.ERROR -> Log.e(TAG, "[WebView] ${consoleMessage.message()} ($loc)")
                    ConsoleMessage.MessageLevel.WARNING -> Log.w(TAG, "[WebView] ${consoleMessage.message()} ($loc)")
                    else -> if (isDebugBuild) Log.d(TAG, "[WebView] ${consoleMessage.message()} ($loc)")
                }
                return super.onConsoleMessage(consoleMessage)
            }
        }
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
