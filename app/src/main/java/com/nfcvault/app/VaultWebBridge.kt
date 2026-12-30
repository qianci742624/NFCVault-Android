package com.nfcvault.app

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Looper
import android.os.PersistableBundle
import android.provider.Settings
import android.util.Base64
import android.util.Log
import android.view.WindowManager
import android.webkit.JavascriptInterface
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * WebView JS 桥接层（暴露为 window.NFCVault）：
 * 从 MainActivity 拆分出所有 @JavascriptInterface 方法，保持原生能力边界清晰。
 *
 * 锁屏守卫策略（F-02 统一收口）：
 * - 所有具副作用的原生动作（NFC/HCE/Root/写卡/自动化/归档/WebDAV/文件选择/剪贴板/外部跳转/设置修改）
 *   及敏感数据读取（卡库、WebDAV 配置、M1 密钥字典、APDU 抓包/规则、自定义 AID、磁贴卡 ID）均经 isAppLocked() 统一拦截。
 * - 仅以下 18 个纯只读 / 启动壳 / 无状态编解码 / 锁状态接口列入显式白名单，避免死锁启动与解锁流程：
 *   1. 启动与外壳 UI：systemAppearance, onThemeChanged, onAppReady, setBackInterceptEnabled,
 *      getHapticPreference, getAppVersion, getAcceptedDisclaimerVersion, acceptDisclaimer, exitApp
 *   2. 锁状态与非敏感布尔偏好：isAppLockEnabled, getBackgroundEmulation, getStopHceOnLock, isCustomApduEnabled
 *   3. 纯无状态 NDEF 编解码（无存储与硬件访问）：describeNdef, encodeNdef, encodeVcard, encodeMultiNdef, extractWifiPass
 */
internal class VaultWebBridge(
    private val activity: MainActivity,
    private val store: VaultStore,
    private val rootEngine: RootUidEngine,
    private val imageStore: CardImageStore,
    private val nfcController: NfcSessionController,
    private val appLockManager: AppLockManager,
    private val webDavManager: WebDavSyncManager,
    private val archive: VaultArchive,
    private val bgExecutor: ExecutorService,
    private val nfcExecutor: ExecutorService,
    private val autoExecutor: ExecutorService = bgExecutor,
    private val webDavExecutor: ExecutorService = bgExecutor,
    private val coverExecutor: ExecutorService = bgExecutor,
) {
    private val webDavUploadOpSeq = AtomicLong(0L)
    private val webDavDownloadOpSeq = AtomicLong(0L)
    private val webDavRestoreLock = Any()
    @Volatile private var pendingWebDavDownloadOpId: Long = 0L
    private var settledWebDavDownloadOpId: Long = 0L

    private fun isAppLocked(): Boolean = appLockManager.needsUnlockOnResume()

    private inline fun requireUnlocked(method: String, action: () -> Unit) {
        if (isAppLocked()) {
            Log.w(TAG, "Blocked bridge call while app locked: $method")
            return
        }
        action()
    }

    private inline fun <T> requireUnlockedOr(method: String, fallback: T, action: () -> T): T {
        if (isAppLocked()) {
            Log.w(TAG, "Blocked bridge call while app locked: $method")
            return fallback
        }
        return action()
    }

    // --- Whitelist: UI shell / boot / read-only non-sensitive getters ---

    @JavascriptInterface
    fun systemAppearance(): String = JSONObject().apply {
        put("scale", activity.resources.configuration.fontScale.toDouble())
        put("dark", activity.isSystemDark())
        if (Build.VERSION.SDK_INT >= 31) {
            val argb = activity.getColor(android.R.color.system_accent1_600)
            put("accent", String.format("#%06x", argb and 0xffffff))
        }
    }.toString()

    @JavascriptInterface
    fun onThemeChanged(mode: String, isDark: Boolean, bgHex: String) {
        activity.handleThemeChanged(mode, isDark, bgHex)
    }

    @JavascriptInterface
    fun onAppReady() {
        activity.runOnUiThread { activity.revealWebViewIfNeeded() }
    }

    @JavascriptInterface
    fun setBackInterceptEnabled(enabled: Boolean) {
        activity.setBackIntercept(enabled)
    }

    @JavascriptInterface
    fun getHapticPreference(): Int = store.getHapticPreferenceState()

    @JavascriptInterface
    fun getAppVersion(): String = try {
        val info = activity.packageManager.getPackageInfo(activity.packageName, 0)
        info.versionName.orEmpty()
    } catch (_: Exception) {
        ""
    }

    @JavascriptInterface
    fun getAcceptedDisclaimerVersion(): String = store.getAcceptedDisclaimerVersion()

    @JavascriptInterface
    fun acceptDisclaimer(version: String) {
        store.setAcceptedDisclaimerVersion(version)
    }

    @JavascriptInterface
    fun exitApp() {
        activity.runOnUiThread {
            activity.finishAffinity()
        }
    }

    @JavascriptInterface
    fun isAppLockEnabled(): Boolean = appLockManager.isEnabled()

    @JavascriptInterface
    fun getBackgroundEmulation(): Boolean = store.isBackgroundEmulationEnabled()

    @JavascriptInterface
    fun getStopHceOnLock(): Boolean = store.isStopHceOnLockEnabled()

    @JavascriptInterface
    fun isCustomApduEnabled(): Boolean = store.isCustomApduEnabled()

    // --- Whitelist: pure stateless NDEF codecs (no storage / hardware side effects) ---

    @JavascriptInterface
    fun describeNdef(base64: String): String = try {
        val decoded = Base64.decode(base64, Base64.DEFAULT)
        val message = android.nfc.NdefMessage(decoded)
        val (kind, summary, value) = NdefCodec.summarizeNdef(message)
        val out = JSONObject().put("kind", kind).put("summary", summary).put("payloadText", value)
        val wifiPass = NdefCodec.extractWifiPassword(message)
        if (wifiPass.isNotEmpty()) out.put("wifiPass", wifiPass)
        out.toString()
    } catch (e: Exception) {
        Log.w(TAG, "describeNdef failed", e)
        ""
    }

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
        } catch (e: Exception) {
            Log.w(TAG, "encodeNdef failed for kind=$kind (err=${e.javaClass.simpleName})")
            ""
        }
    }

    @JavascriptInterface
    fun encodeVcard(name: String, phone: String, email: String, url: String): String {
        return try {
            val bytes = NdefCodec.buildVcardMessage(name, phone, email, url)
            if (bytes.isEmpty()) "" else Base64.encodeToString(bytes, Base64.NO_WRAP)
        } catch (e: Exception) {
            Log.w(TAG, "encodeVcard failed (err=${e.javaClass.simpleName})")
            ""
        }
    }

    @JavascriptInterface
    fun encodeMultiNdef(recordsJson: String, aarPackage: String): String {
        return try {
            val bytes = NdefCodec.buildMultiRecordMessage(recordsJson, aarPackage)
            if (bytes.isEmpty()) "" else Base64.encodeToString(bytes, Base64.NO_WRAP)
        } catch (e: Exception) {
            Log.w(TAG, "encodeMultiNdef failed (err=${e.javaClass.simpleName})")
            ""
        }
    }

    @JavascriptInterface
    fun extractWifiPass(base64: String): String {
        return try {
            val decoded = Base64.decode(base64, Base64.DEFAULT)
            val message = android.nfc.NdefMessage(decoded)
            NdefCodec.extractWifiPassword(message)
        } catch (e: Exception) {
            Log.w(TAG, "extractWifiPass failed", e)
            ""
        }
    }

    // --- Guarded: UI hardware feedback, local trigger, media/QR pickers & archives ---

    @JavascriptInterface
    fun triggerHaptic(heavy: Boolean) = requireUnlocked("triggerHaptic") {
        activity.hapticTickAsync(heavy)
    }

    @JavascriptInterface
    fun setHapticEnabled(enabled: Boolean) = requireUnlocked("setHapticEnabled") {
        activity.setHapticEnabledInternal(enabled)
        store.setHapticEnabled(enabled)
    }

    @JavascriptInterface
    fun setKeepScreenOn(enabled: Boolean) = requireUnlocked("setKeepScreenOn") {
        activity.runOnUiThread {
            if (enabled) {
                activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            } else {
                activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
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
    ): String = requireUnlockedOr(
        "triggerLocalCard",
        JSONObject().put("ok", false).put("message", "应用已锁定").toString()
    ) {
        val res = LocalTriggerEngine.trigger(activity, ndefBase64, kind, payloadText, wifiPass, uid)
        if (res.optBoolean("ok")) {
            activity.hapticTickAsync(false)
        }
        res.toString()
    }

    @JavascriptInterface
    fun pickCardImage(target: String) = requireUnlocked("pickCardImage") {
        activity.launchCardImagePicker(target)
    }

    @JavascriptInterface
    fun deleteCardImage(fileName: String) = requireUnlocked("deleteCardImage") {
        if (fileName.isBlank()) return@requireUnlocked
        activity.executeSafe(bgExecutor, "bridge.bg") {
            imageStore.deleteImage(fileName)
        }
    }

    @JavascriptInterface
    fun pickQrImage() = requireUnlocked("pickQrImage") {
        activity.launchQrImagePicker()
    }

    @JavascriptInterface
    fun scanQrCode() = requireUnlocked("scanQrCode") {
        activity.launchQrScanner()
    }

    @JavascriptInterface
    fun openArchive(export: Boolean, password: String) = requireUnlocked("openArchive") {
        activity.launchArchivePicker(export, password)
    }

    @JavascriptInterface
    fun finishArchive(commit: Boolean) = requireUnlocked("finishArchive") {
        activity.finishArchiveMerge(commit)
    }

    @JavascriptInterface
    fun getCardsJson(): String {
        if (isAppLocked()) return "__NFCVAULT_READ_ERROR__:应用已锁定"
        return store.getCardsJson()
    }

    @JavascriptInterface
    fun saveCardsJson(json: String): Boolean = requireUnlockedOr("saveCardsJson", false) {
        store.saveCardsJson(json)
    }

    // --- Guarded: NFC scan, write & HCE ---

    @JavascriptInterface
    fun setScanMode(enabled: Boolean) = requireUnlocked("setScanMode") {
        nfcController.setScanMode(enabled)
    }

    @JavascriptInterface
    fun startScanSession(sessionId: String, purpose: String): Boolean =
        requireUnlockedOr("startScanSession", false) {
            nfcController.startScanSession(sessionId, purpose)
        }

    @JavascriptInterface
    fun startWriteMode(ndefBase64: String, label: String): Boolean =
        requireUnlockedOr("startWriteMode", false) {
            nfcController.startWriteMode(ndefBase64, label, "", "")
        }

    @JavascriptInterface
    fun startWriteModeWithGuard(
        ndefBase64: String,
        label: String,
        sessionId: String,
        expectedTagJson: String
    ): Boolean = requireUnlockedOr("startWriteModeWithGuard", false) {
        nfcController.startWriteMode(ndefBase64, label, sessionId, expectedTagJson)
    }

    @JavascriptInterface
    fun stopWriteMode() = requireUnlocked("stopWriteMode") {
        nfcController.stopWriteMode("")
    }

    @JavascriptInterface
    fun activateHceCard(cardId: String, cardName: String, ndefBase64: String): Boolean =
        requireUnlockedOr("activateHceCard", false) {
            nfcController.activateHceCard(cardId, cardName, ndefBase64)
        }

    @JavascriptInterface
    fun stopHceEmulation() = requireUnlocked("stopHceEmulation") {
        nfcController.stopHceEmulation()
    }

    // --- Guarded: Root UID emulation ---

    @JavascriptInterface
    fun probeRootAsync() = requireUnlocked("probeRootAsync") {
        activity.executeSafe(bgExecutor, "bridge.bg") {
            val result = rootEngine.probeEnvironment()
            activity.dispatchEvent("onRootProbe", result.toString())
        }
    }

    @JavascriptInterface
    fun applyRootUidAsync(cardId: String, uid: String, sak: String) = requireUnlocked("applyRootUidAsync") {
        activity.executeSafe(bgExecutor, "bridge.bg") {
            val result = rootEngine.applyStaticUid(cardId, uid, sak)
            nfcController.pushHardwareStatus()
            activity.dispatchEvent("onRootAction", result.toString())
        }
    }

    @JavascriptInterface
    fun applyRootUidFullAsync(cardId: String, uid: String, sak: String, atqa: String, ats: String) =
        requireUnlocked("applyRootUidFullAsync") {
            activity.executeSafe(bgExecutor, "bridge.bg") {
                val result = rootEngine.applyStaticUid(cardId, uid, sak, atqa, ats)
                nfcController.pushHardwareStatus()
                activity.dispatchEvent("onRootAction", result.toString())
            }
        }

    @JavascriptInterface
    fun setSyncFullRf(enabled: Boolean) = requireUnlocked("setSyncFullRf") {
        store.setSyncFullRfEnabled(enabled)
    }

    @JavascriptInterface
    fun restoreRootUidAsync() = requireUnlocked("restoreRootUidAsync") {
        activity.executeSafe(bgExecutor, "bridge.bg") {
            val result = rootEngine.restoreDefaultUid()
            activity.runOnUiThread {
                nfcController.pushHardwareStatus()
            }
            activity.dispatchEvent("onRootAction", result.toString())
        }
    }

    @JavascriptInterface
    fun setPreferredConfigPath(path: String): Boolean = requireUnlockedOr("setPreferredConfigPath", false) {
        val clean = path.trim()
        if (clean.isNotEmpty() && !RootUidEngine.isValidConfigPath(clean)) {
            Log.w(TAG, "Rejected invalid NFC config path")
            return@requireUnlockedOr false
        }
        store.setPreferredConfigPath(clean)
        rootEngine.invalidateCache()
        true
    }

    @JavascriptInterface
    fun setSyncSak(enabled: Boolean) = requireUnlocked("setSyncSak") {
        store.setSyncSakEnabled(enabled)
    }

    // --- Guarded: System actions, security settings & WebDAV sync ---

    @JavascriptInterface
    fun openExternalUrl(url: String): Boolean = requireUnlockedOr("openExternalUrl", false) {
        val trimmed = url.trim()
        if (trimmed.any { it.code <= 0x1F || it.code == 0x7F }) return@requireUnlockedOr false
        val parsed = try { Uri.parse(trimmed) } catch (_: Exception) { return@requireUnlockedOr false }
        val scheme = parsed.scheme?.lowercase().orEmpty()
        if ((scheme != "https" && scheme != "http") || parsed.host.isNullOrBlank()) {
            return@requireUnlockedOr false
        }
        if (activity.isFinishing || activity.isDestroyed) return@requireUnlockedOr false
        val launch = {
            try {
                val intent = Intent(Intent.ACTION_VIEW, parsed).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                activity.startActivity(intent)
                true
            } catch (e: Exception) {
                Log.w(TAG, "Unable to open external url (scheme=$scheme, err=${e.javaClass.simpleName})")
                false
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return@requireUnlockedOr launch()
        }
        val launched = AtomicBoolean(false)
        val latch = CountDownLatch(1)
        activity.runOnUiThread {
            try {
                if (!activity.isFinishing && !activity.isDestroyed) {
                    launched.set(launch())
                }
            } finally {
                latch.countDown()
            }
        }
        try {
            latch.await(1500L, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        launched.get()
    }

    @JavascriptInterface
    fun openNfcSettings() = requireUnlocked("openNfcSettings") {
        activity.runOnUiThread {
            try {
                activity.startActivity(Intent(Settings.ACTION_NFC_SETTINGS))
            } catch (_: Exception) {
                try {
                    activity.startActivity(Intent(Settings.ACTION_SETTINGS))
                } catch (e: Exception) {
                    Log.w(TAG, "Unable to open system settings", e)
                }
            }
        }
    }

    @JavascriptInterface
    fun copyText(text: String) = requireUnlocked("copyText") {
        activity.runOnUiThread {
            val cm = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val clip = ClipData.newPlainText("NFCVault X", text)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                clip.description.extras = PersistableBundle().apply {
                    putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
                }
            }
            cm.setPrimaryClip(clip)
        }
    }

    @JavascriptInterface
    fun setAppLockEnabled(enabled: Boolean): Boolean = requireUnlockedOr("setAppLockEnabled", false) {
        val ok = appLockManager.setEnabled(activity, enabled)
        if (ok) {
            activity.applyAppLockWindowSecurity(enabled)
            WalletWidgetProvider.requestUpdate(activity.applicationContext)
            NfcQuickTileService.requestTileRefresh(activity.applicationContext)
            HceKeepAliveService.refreshIfRunning(activity.applicationContext)
        }
        ok
    }

    @JavascriptInterface
    fun setBackgroundEmulation(enabled: Boolean) = requireUnlocked("setBackgroundEmulation") {
        if (enabled) activity.requestNotificationPermissionIfNeeded()
        nfcController.setBackgroundEmulation(enabled)
    }

    @JavascriptInterface
    fun setStopHceOnLock(enabled: Boolean) = requireUnlocked("setStopHceOnLock") {
        store.setStopHceOnLockEnabled(enabled)
    }

    @JavascriptInterface
    fun getWebDavConfig(): String = requireUnlockedOr("getWebDavConfig", "{}") {
        webDavManager.getConfigJson()
    }

    @JavascriptInterface
    fun saveWebDavConfig(
        url: String,
        username: String,
        password: String,
        passphrase: String,
        autoSync: Boolean
    ): Boolean = requireUnlockedOr("saveWebDavConfig", false) {
        webDavManager.saveConfig(url, username, password, passphrase, autoSync)
    }

    @JavascriptInterface
    fun syncWebDavUploadAsync(): Long = requireUnlockedOr("syncWebDavUploadAsync", 0L) {
        val opId = webDavUploadOpSeq.incrementAndGet()
        val accepted = activity.executeSafe(webDavExecutor, "bridge.webdav.upload") {
            val snapshotJson = try {
                archive.buildSnapshotWithImagesJson()
            } catch (e: Throwable) {
                activity.dispatchEvent(
                    "onWebDavResult",
                    JSONObject()
                        .put("ok", false)
                        .put("opType", "upload")
                        .put("opId", opId)
                        .put("message", e.message ?: "本地卡库读取异常，已阻止上传以防覆盖云端备份")
                        .toString()
                )
                return@executeSafe
            }
            val res = webDavManager.uploadEncrypted(snapshotJson)
            res.put("opType", "upload")
            res.put("opId", opId)
            activity.dispatchEvent("onWebDavResult", res.toString())
        }
        if (accepted) opId else 0L
    }

    /**
     * 安全拉取云端备份：解密后复用 VaultArchive 的预览、去重与并发变动检测，绝不直接覆盖本地卡库。
     */
    @JavascriptInterface
    fun syncWebDavDownloadAsync(): Boolean = requireUnlockedOr("syncWebDavDownloadAsync", false) {
        val opId = synchronized(webDavRestoreLock) {
            val next = webDavDownloadOpSeq.incrementAndGet()
            pendingWebDavDownloadOpId = next
            next
        }
        val accepted = activity.executeSafe(webDavExecutor, "bridge.webdav.download") {
            val (plainJson, err) = webDavManager.downloadDecryptedJson()
            if (plainJson == null) {
                val isCurrent = synchronized(webDavRestoreLock) {
                    if (pendingWebDavDownloadOpId == opId) {
                        pendingWebDavDownloadOpId = 0L
                        true
                    } else false
                }
                if (isCurrent) {
                    archive.discard(VaultArchive.SOURCE_WEBDAV, opId)
                    activity.dispatchEvent(
                        "onWebDavResult",
                        JSONObject().put("ok", false).put("opType", "download").put("opId", opId).put("message", err).toString()
                    )
                }
                return@executeSafe
            }
            try {
                val prepared = archive.preparePreviewFromJson(plainJson)
                val published = synchronized(webDavRestoreLock) {
                    if (pendingWebDavDownloadOpId != opId) {
                        false
                    } else {
                        archive.publishPreparedPreview(VaultArchive.SOURCE_WEBDAV, prepared, opId) {
                            pendingWebDavDownloadOpId == opId
                        }
                    }
                }
                if (!published) return@executeSafe
                val preview = prepared.previewJson
                preview.put("ok", true)
                preview.put("opType", "download")
                preview.put("opId", opId)
                preview.put("preview", true)
                preview.put("source", "webdav")
                activity.dispatchEvent("onWebDavResult", preview.toString())
            } catch (e: Throwable) {
                val isCurrent = synchronized(webDavRestoreLock) {
                    if (pendingWebDavDownloadOpId == opId) {
                        pendingWebDavDownloadOpId = 0L
                        true
                    } else false
                }
                if (isCurrent) {
                    archive.discard(VaultArchive.SOURCE_WEBDAV, opId)
                    activity.dispatchEvent(
                        "onWebDavResult",
                        JSONObject()
                            .put("ok", false)
                            .put("opType", "download")
                            .put("opId", opId)
                            .put("message", if (e is StackOverflowError) "云端备份 JSON 嵌套过深，已拦截" else (e.message ?: "云端备份格式无效，无法预览"))
                            .toString()
                    )
                }
            }
        }
        if (!accepted) synchronized(webDavRestoreLock) {
            if (pendingWebDavDownloadOpId == opId) pendingWebDavDownloadOpId = 0L
        }
        accepted
    }

    @JavascriptInterface
    fun finishWebDavRestore(commit: Boolean, requestedOpId: Long): Boolean {
        val opId = synchronized(webDavRestoreLock) {
            val active = pendingWebDavDownloadOpId
            val target = if (requestedOpId > 0L) requestedOpId else active
            if (target <= 0L || target != active || target == settledWebDavDownloadOpId) {
                return false
            }
            settledWebDavDownloadOpId = target
            pendingWebDavDownloadOpId = 0L
            target
        }
        if (isAppLocked()) {
            archive.discard(VaultArchive.SOURCE_WEBDAV, opId)
            activity.dispatchEvent(
                "onWebDavResult",
                JSONObject()
                    .put("ok", false)
                    .put("opType", "download")
                    .put("opId", opId)
                    .put("cancelled", true)
                    .put("message", "应用已锁定，已取消云端恢复，请解锁后重新拉取")
                    .toString()
            )
            return true
        }
        if (!commit) {
            return activity.executeSafe(bgExecutor, "webdav.discard") {
                archive.discard(VaultArchive.SOURCE_WEBDAV, opId)
                activity.dispatchEvent(
                    "onWebDavResult",
                    JSONObject().put("ok", true).put("opType", "download").put("opId", opId).put("cancelled", true).put("message", "已取消云端恢复").toString()
                )
            }
        }
        val accepted = activity.executeSafe(bgExecutor, "webdav.merge") {
            try {
                val merged = archive.merge(VaultArchive.SOURCE_WEBDAV, opId)
                activity.dispatchEvent(
                    "onWebDavResult",
                    JSONObject()
                        .put("ok", true)
                        .put("opType", "download")
                        .put("opId", opId)
                        .put("merged", merged)
                        .put("message", "已安全合并 $merged 张云端卡片")
                        .toString()
                )
            } catch (e: Throwable) {
                activity.dispatchEvent(
                    "onWebDavResult",
                    JSONObject()
                        .put("ok", false)
                        .put("opType", "download")
                        .put("opId", opId)
                        .put("message", e.message ?: "云端合并失败，本地数据未改动")
                        .toString()
                )
            }
        }
        if (!accepted) {
            synchronized(webDavRestoreLock) {
                if (settledWebDavDownloadOpId == opId) settledWebDavDownloadOpId = 0L
            }
            archive.discard(VaultArchive.SOURCE_WEBDAV, opId)
        }
        return accepted
    }

    // --- Guarded: Pro Tools, Quick Tile, Desktop Shortcuts, SAF & HCE Sniffer ---

    @JavascriptInterface
    fun startProTool(toolName: String, paramsJson: String): Boolean =
        requireUnlockedOr("startProTool", false) {
            nfcController.startProToolMode(toolName, paramsJson)
        }

    @JavascriptInterface
    fun stopProTool() = requireUnlocked("stopProTool") {
        nfcController.stopProToolMode()
    }

    @JavascriptInterface
    fun pinCardShortcut(cardId: String, cardName: String, mode: String): Boolean =
        requireUnlockedOr("pinCardShortcut", false) {
            activity.pinCardShortcut(cardId, cardName, mode)
        }

    @JavascriptInterface
    fun getQuickTileCardId(): String = requireUnlockedOr("getQuickTileCardId", "") {
        store.getQuickTileCardId()
    }

    @JavascriptInterface
    fun setQuickTileCardId(cardId: String) = requireUnlocked("setQuickTileCardId") {
        store.setQuickTileCardId(cardId)
        nfcController.requestQuickTileUpdate()
        nfcController.pushHardwareStatus()
    }

    @JavascriptInterface
    fun exportMfdDump(dumpBase64: String, fileName: String) = requireUnlocked("exportMfdDump") {
        activity.launchMfdExport(dumpBase64, fileName)
    }

    @JavascriptInterface
    fun importMfdDump() = requireUnlocked("importMfdDump") {
        activity.launchMfdImport()
    }

    @JavascriptInterface
    fun exportNtagBin(dumpBase64: String, fileName: String) = requireUnlocked("exportNtagBin") {
        activity.launchNtagBinExport(dumpBase64, fileName)
    }

    @JavascriptInterface
    fun importNtagBin() = requireUnlocked("importNtagBin") {
        activity.launchNtagBinImport()
    }

    @JavascriptInterface
    fun exportSerialCsv(csvText: String, fileName: String) = requireUnlocked("exportSerialCsv") {
        activity.launchSerialCsvExport(csvText, fileName)
    }

    @JavascriptInterface
    fun importSerialCsv() = requireUnlocked("importSerialCsv") {
        activity.launchSerialCsvImport()
    }

    @JavascriptInterface
    fun getHceApduLogs(): String = requireUnlockedOr("getHceApduLogs", "[]") {
        NdefHceService.getCapturedLogsJson()
    }

    @JavascriptInterface
    fun clearHceApduLogs() = requireUnlocked("clearHceApduLogs") {
        NdefHceService.clearCapturedLogs()
    }

    @JavascriptInterface
    fun setCustomApduEnabled(enabled: Boolean) = requireUnlocked("setCustomApduEnabled") {
        store.setCustomApduEnabled(enabled)
    }

    @JavascriptInterface
    fun getCustomApduRules(): String = requireUnlockedOr("getCustomApduRules", "[]") {
        store.getCustomApduRulesJson()
    }

    @JavascriptInterface
    fun saveCustomApduRules(rulesJson: String) = requireUnlocked("saveCustomApduRules") {
        val sanitized = sanitizeCustomApduRulesJson(rulesJson) ?: run {
            Log.w(TAG, "saveCustomApduRules rejected invalid JSON")
            return@requireUnlocked
        }
        store.setCustomApduRulesJson(sanitized)
    }

    @JavascriptInterface
    fun getCustomHceAids(): String = requireUnlockedOr("getCustomHceAids", "[]") {
        store.getCustomHceAidsJson()
    }

    @JavascriptInterface
    fun setCustomHceAids(aidsJson: String): String = requireUnlockedOr(
        "setCustomHceAids",
        JSONObject().put("ok", false).put("message", "应用已锁定").toString()
    ) {
        nfcController.applyCustomHceAids(aidsJson).toString()
    }

    @JavascriptInterface
    fun fetchCoverImageAsync(url: String) = requireUnlocked("fetchCoverImageAsync") {
        activity.executeSafe(coverExecutor, "bridge.cover") {
            val res = imageStore.fetchMediaMetadataFromUrl(url)
            val payload = JSONObject().apply {
                put("ok", res.fileName != null)
                put("sourceUrl", url)
                put("fileName", res.fileName ?: "")
                put("title", res.title)
                put("resolvedUrl", res.resolvedUrl)
                put("error", res.error)
            }
            activity.dispatchEvent("onCoverFetched", payload.toString())
        }
    }

    @JavascriptInterface
    fun getM1KeyDictJson(): String = requireUnlockedOr("getM1KeyDictJson", "{}") {
        JSONObject().apply {
            put("useDefaults", store.isM1UseDefaultKeys())
            put("defaultCount", MifareClassicEngine.defaultKeyCount)
            put("customKeys", JSONArray(store.getM1CustomKeysList()))
        }.toString()
    }

    @JavascriptInterface
    fun saveM1KeyDict(keysJson: String, useDefaults: Boolean): Boolean =
        requireUnlockedOr("saveM1KeyDict", false) {
            val list = mutableListOf<String>()
            try {
                val arr = JSONArray(keysJson)
                for (i in 0 until arr.length()) {
                    val k = (arr.opt(i) as? String)?.trim().orEmpty()
                    if (k.isNotEmpty()) list.add(k)
                }
            } catch (_: Exception) {
                return@requireUnlockedOr false
            }
            store.setM1CustomKeys(list, useDefaults)
        }

    @JavascriptInterface
    fun importM1KeyDictFile() = requireUnlocked("importM1KeyDictFile") {
        activity.launchM1DictImport()
    }

    @JavascriptInterface
    fun exportM1KeyDictFile() = requireUnlocked("exportM1KeyDictFile") {
        activity.launchM1DictExport()
    }

    @JavascriptInterface
    fun runAutomationStepsAsync(stepsJson: String, title: String) = requireUnlocked("runAutomationStepsAsync") {
        AutomationEngine.executeStepsAsync(activity, stepsJson, title.ifBlank { "组合任务" }, autoExecutor) { res ->
            if (res.optBoolean("ok")) activity.hapticTickAsync(false)
            activity.dispatchEvent("onAutomationResult", res.toString())
        }
    }

    @JavascriptInterface
    fun showToast(message: String, isError: Boolean) = requireUnlocked("showToast") {
        val clean = message.trim().take(120)
        if (clean.isEmpty()) return@requireUnlocked
        val duration = if (isError) android.widget.Toast.LENGTH_LONG else android.widget.Toast.LENGTH_SHORT
        activity.runOnUiThread {
            if (!activity.isFinishing && !activity.isDestroyed) {
                android.widget.Toast.makeText(activity.applicationContext, clean, duration).show()
            }
        }
    }

    companion object {
        internal val LOCK_EXEMPT_WHITELIST: Set<String> = setOf(
            "systemAppearance",
            "onThemeChanged",
            "onAppReady",
            "setBackInterceptEnabled",
            "getHapticPreference",
            "getAppVersion",
            "getAcceptedDisclaimerVersion",
            "acceptDisclaimer",
            "exitApp",
            "isAppLockEnabled",
            "getBackgroundEmulation",
            "getStopHceOnLock",
            "isCustomApduEnabled",
            "describeNdef",
            "encodeNdef",
            "encodeVcard",
            "encodeMultiNdef",
            "extractWifiPass",
        )

        private val APDU_HEX_REGEX = Regex("^[0-9A-Fa-f]{4,512}$")
        private const val MAX_CUSTOM_APDU_RULES = 64

        /**
         * Validates and normalizes custom HCE APDU response rules matching the frontend & NdefHceService schema:
         * { label, matchPrefix, responseHex, enabled } (also accepts legacy name/matchHex keys).
         */
        internal fun sanitizeCustomApduRulesJson(rulesJson: String): String? = try {
            val arr = org.json.JSONArray(rulesJson)
            val out = org.json.JSONArray()
            val limit = minOf(arr.length(), MAX_CUSTOM_APDU_RULES)
            for (i in 0 until limit) {
                val obj = arr.optJSONObject(i) ?: continue
                val rawPrefix = obj.optString("matchPrefix", "").ifBlank { obj.optString("matchHex", "") }
                val matchPrefix = NdefHceService.parseStrictHexBytesString(rawPrefix) ?: continue
                val responseHex = NdefHceService.parseStrictHexBytesString(obj.optString("responseHex", "")) ?: continue
                if (!APDU_HEX_REGEX.matches(matchPrefix) || !APDU_HEX_REGEX.matches(responseHex)) continue
                val label = obj.optString("label", "").ifBlank { obj.optString("name", "") }.trim().take(40)
                val enabled = obj.optBoolean("enabled", true)
                out.put(
                    JSONObject()
                        .put("label", label)
                        .put("matchPrefix", matchPrefix)
                        .put("responseHex", responseHex)
                        .put("enabled", enabled)
                )
            }
            out.toString()
        } catch (_: Exception) {
            null
        }

        private const val TAG = "VaultWebBridge"
    }
}
