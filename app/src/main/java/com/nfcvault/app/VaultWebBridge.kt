package com.nfcvault.app

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Base64
import android.util.Log
import android.view.WindowManager
import android.webkit.JavascriptInterface
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ExecutorService
import java.util.concurrent.atomic.AtomicLong

/**
 * WebView JS 桥接层（暴露为 window.NFCVault）：
 * 从 MainActivity 拆分出所有 @JavascriptInterface 方法，保持原生能力边界清晰。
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
) {
    private val webDavOpSeq = AtomicLong(0L)
    @Volatile private var activeWebDavOpId: Long = 0L

    private fun isAppLocked(): Boolean = appLockManager.needsUnlockOnResume()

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
    fun triggerHaptic(heavy: Boolean) {
        if (!activity.isHapticEnabledInternal()) return
        activity.executeSafe(nfcExecutor, "bridge.nfc") { activity.hapticTick(heavy) }
    }

    @JavascriptInterface
    fun getHapticPreference(): Int = store.getHapticPreferenceState()

    @JavascriptInterface
    fun setHapticEnabled(enabled: Boolean) {
        activity.setHapticEnabledInternal(enabled)
        store.setHapticEnabled(enabled)
    }

    @JavascriptInterface
    fun setKeepScreenOn(enabled: Boolean) {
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
    ): String {
        val res = LocalTriggerEngine.trigger(activity, ndefBase64, kind, payloadText, wifiPass, uid)
        if (res.optBoolean("ok")) {
            activity.hapticTickAsync(false)
        }
        return res.toString()
    }

    @JavascriptInterface
    fun pickCardImage(target: String) {
        activity.launchCardImagePicker(target)
    }

    @JavascriptInterface
    fun deleteCardImage(fileName: String) {
        if (fileName.isBlank()) return
        activity.executeSafe(bgExecutor, "bridge.bg") {
            imageStore.deleteImage(fileName)
        }
    }

    @JavascriptInterface
    fun pickQrImage() {
        activity.launchQrImagePicker()
    }

    @JavascriptInterface
    fun scanQrCode() {
        activity.launchQrScanner()
    }

    @JavascriptInterface
    fun describeNdef(base64: String): String = try {
        val decoded = Base64.decode(base64, Base64.DEFAULT)
        val message = android.nfc.NdefMessage(decoded)
        val (kind, summary, value) = NdefCodec.summarizeNdef(message)
        JSONObject().put("kind", kind).put("summary", summary).put("payloadText", value).toString()
    } catch (e: Exception) {
        Log.w(TAG, "describeNdef failed", e)
        ""
    }

    @JavascriptInterface
    fun openArchive(export: Boolean, password: String) {
        activity.launchArchivePicker(export, password)
    }

    @JavascriptInterface
    fun finishArchive(commit: Boolean) {
        activity.finishArchiveMerge(commit)
    }

    @JavascriptInterface
    fun getCardsJson(): String {
        if (isAppLocked()) return "__NFCVAULT_READ_ERROR__:应用已锁定"
        return store.getCardsJson()
    }

    @JavascriptInterface
    fun saveCardsJson(json: String): Boolean {
        if (isAppLocked()) return false
        return store.saveCardsJson(json)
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
            Log.w(TAG, "encodeNdef failed for kind=$kind", e)
            ""
        }
    }

    @JavascriptInterface
    fun encodeVcard(name: String, phone: String, email: String, url: String): String {
        return try {
            val bytes = NdefCodec.buildVcardMessage(name, phone, email, url)
            if (bytes.isEmpty()) "" else Base64.encodeToString(bytes, Base64.NO_WRAP)
        } catch (e: Exception) {
            Log.w(TAG, "encodeVcard failed", e)
            ""
        }
    }

    @JavascriptInterface
    fun encodeMultiNdef(recordsJson: String, aarPackage: String): String {
        return try {
            val bytes = NdefCodec.buildMultiRecordMessage(recordsJson, aarPackage)
            if (bytes.isEmpty()) "" else Base64.encodeToString(bytes, Base64.NO_WRAP)
        } catch (e: Exception) {
            Log.w(TAG, "encodeMultiNdef failed", e)
            ""
        }
    }

    @JavascriptInterface
    fun extractWifiPass(base64: String): String {
        return try {
            val decoded = Base64.decode(base64, Base64.DEFAULT)
            val message = android.nfc.NdefMessage(decoded)
            val rec = message.records.firstOrNull() ?: return ""
            NdefCodec.extractWifiCredentials(rec.payload).second
        } catch (e: Exception) {
            Log.w(TAG, "extractWifiPass failed", e)
            ""
        }
    }

    @JavascriptInterface
    fun setScanMode(enabled: Boolean) {
        nfcController.setScanMode(enabled)
    }

    @JavascriptInterface
    fun startScanSession(sessionId: String, purpose: String): Boolean {
        return nfcController.startScanSession(sessionId, purpose)
    }

    @JavascriptInterface
    fun stopScanSession(sessionId: String) {
        nfcController.stopScanSession(sessionId)
    }

    @JavascriptInterface
    fun startWriteMode(ndefBase64: String, label: String): Boolean {
        return nfcController.startWriteMode(ndefBase64, label, "", "")
    }

    @JavascriptInterface
    fun startWriteModeWithGuard(
        ndefBase64: String,
        label: String,
        sessionId: String,
        expectedTagJson: String
    ): Boolean {
        return nfcController.startWriteMode(ndefBase64, label, sessionId, expectedTagJson)
    }

    @JavascriptInterface
    fun stopWriteMode() {
        nfcController.stopWriteMode("")
    }

    @JavascriptInterface
    fun stopWriteSession(sessionId: String) {
        nfcController.stopWriteMode(sessionId)
    }

    @JavascriptInterface
    fun activateHceCard(cardId: String, cardName: String, ndefBase64: String): Boolean {
        return nfcController.activateHceCard(cardId, cardName, ndefBase64)
    }

    @JavascriptInterface
    fun stopHceEmulation() {
        nfcController.stopHceEmulation()
    }

    @JavascriptInterface
    fun probeRootAsync() {
        if (isAppLocked()) return
        activity.executeSafe(bgExecutor, "bridge.bg") {
            val result = rootEngine.probeEnvironment()
            activity.dispatchEvent("onRootProbe", result.toString())
        }
    }

    @JavascriptInterface
    fun applyRootUidAsync(cardId: String, uid: String, sak: String) {
        if (isAppLocked()) return
        activity.executeSafe(bgExecutor, "bridge.bg") {
            val result = rootEngine.applyStaticUid(cardId, uid, sak)
            nfcController.pushHardwareStatus()
            activity.dispatchEvent("onRootAction", result.toString())
        }
    }

    @JavascriptInterface
    fun applyRootUidFullAsync(cardId: String, uid: String, sak: String, atqa: String, ats: String) {
        if (isAppLocked()) return
        activity.executeSafe(bgExecutor, "bridge.bg") {
            val result = rootEngine.applyStaticUid(cardId, uid, sak, atqa, ats)
            nfcController.pushHardwareStatus()
            activity.dispatchEvent("onRootAction", result.toString())
        }
    }

    @JavascriptInterface
    fun setSyncFullRf(enabled: Boolean) {
        if (isAppLocked()) return
        store.setSyncFullRfEnabled(enabled)
    }

    @JavascriptInterface
    fun restoreRootUidAsync() {
        if (isAppLocked()) return
        activity.executeSafe(bgExecutor, "bridge.bg") {
            val result = rootEngine.restoreDefaultUid()
            activity.runOnUiThread {
                nfcController.pushHardwareStatus()
            }
            activity.dispatchEvent("onRootAction", result.toString())
        }
    }

    @JavascriptInterface
    fun setPreferredConfigPath(path: String): Boolean {
        if (isAppLocked()) return false
        val clean = path.trim()
        if (clean.isNotEmpty() && !RootUidEngine.isValidConfigPath(clean)) {
            Log.w("VaultWebBridge", "Rejected invalid NFC config path")
            return false
        }
        store.setPreferredConfigPath(clean)
        rootEngine.invalidateCache()
        return true
    }

    @JavascriptInterface
    fun setSyncSak(enabled: Boolean) {
        store.setSyncSakEnabled(enabled)
    }

    @JavascriptInterface
    fun getAppVersion(): String = try {
        val info = activity.packageManager.getPackageInfo(activity.packageName, 0)
        info.versionName.orEmpty()
    } catch (_: Exception) {
        ""
    }

    @JavascriptInterface
    fun openExternalUrl(url: String): Boolean {
        val trimmed = url.trim()
        if (!trimmed.startsWith("https://") && !trimmed.startsWith("http://")) return false
        return try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(trimmed)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(intent)
            true
        } catch (e: Exception) {
            Log.w(TAG, "Unable to open external url: $trimmed", e)
            false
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
        activity.runOnUiThread {
            activity.finishAffinity()
        }
    }

    @JavascriptInterface
    fun openNfcSettings() {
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
    fun copyText(text: String) {
        activity.runOnUiThread {
            val cm = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("NFCVault X", text))
        }
    }

    @JavascriptInterface
    fun isAppLockEnabled(): Boolean = appLockManager.isEnabled()

    @JavascriptInterface
    fun setAppLockEnabled(enabled: Boolean): Boolean {
        if (isAppLocked()) return false
        val ok = appLockManager.setEnabled(activity, enabled)
        if (ok) {
            activity.applyAppLockWindowSecurity(enabled)
        }
        return ok
    }

    @JavascriptInterface
    fun getBackgroundEmulation(): Boolean = store.isBackgroundEmulationEnabled()

    @JavascriptInterface
    fun setBackgroundEmulation(enabled: Boolean) {
        if (isAppLocked()) return
        if (enabled) activity.requestNotificationPermissionIfNeeded()
        nfcController.setBackgroundEmulation(enabled)
    }

    @JavascriptInterface
    fun getStopHceOnLock(): Boolean = store.isStopHceOnLockEnabled()

    @JavascriptInterface
    fun setStopHceOnLock(enabled: Boolean) {
        if (isAppLocked()) return
        store.setStopHceOnLockEnabled(enabled)
    }

    @JavascriptInterface
    fun getWebDavConfig(): String = webDavManager.getConfigJson()

    @JavascriptInterface
    fun saveWebDavConfig(
        url: String,
        username: String,
        password: String,
        passphrase: String,
        autoSync: Boolean
    ): Boolean {
        return webDavManager.saveConfig(url, username, password, passphrase, autoSync)
    }

    @JavascriptInterface
    fun syncWebDavUploadAsync() {
        if (isAppLocked()) return
        val opId = webDavOpSeq.incrementAndGet()
        activeWebDavOpId = opId
        activity.executeSafe(bgExecutor, "bridge.bg") {
            val snapshotJson = try {
                archive.buildSnapshotWithImagesJson()
            } catch (e: Exception) {
                activity.dispatchEvent(
                    "onWebDavResult",
                    JSONObject()
                        .put("ok", false)
                        .put("opId", opId)
                        .put("message", e.message ?: "本地卡库读取异常，已阻止上传以防覆盖云端备份")
                        .toString()
                )
                return@executeSafe
            }
            val res = webDavManager.uploadEncrypted(snapshotJson)
            res.put("opId", opId)
            activity.dispatchEvent("onWebDavResult", res.toString())
        }
    }

    /**
     * 安全拉取云端备份：解密后复用 VaultArchive 的预览、去重与并发变动检测，绝不直接覆盖本地卡库。
     */
    @JavascriptInterface
    fun syncWebDavDownloadAsync() {
        if (isAppLocked()) return
        val opId = webDavOpSeq.incrementAndGet()
        activeWebDavOpId = opId
        activity.executeSafe(bgExecutor, "bridge.bg") {
            val (plainJson, err) = webDavManager.downloadDecryptedJson()
            if (plainJson == null) {
                activity.dispatchEvent(
                    "onWebDavResult",
                    JSONObject().put("ok", false).put("opId", opId).put("message", err).toString()
                )
                return@executeSafe
            }
            try {
                val preview = archive.previewFromJson(plainJson)
                preview.put("ok", true)
                preview.put("opId", opId)
                preview.put("preview", true)
                preview.put("source", "webdav")
                activity.dispatchEvent("onWebDavResult", preview.toString())
            } catch (e: Exception) {
                archive.discard(VaultArchive.SOURCE_WEBDAV)
                activity.dispatchEvent(
                    "onWebDavResult",
                    JSONObject()
                        .put("ok", false)
                        .put("opId", opId)
                        .put("message", e.message ?: "云端备份格式无效，无法预览")
                        .toString()
                )
            }
        }
    }

    @JavascriptInterface
    fun finishWebDavRestore(commit: Boolean) {
        if (isAppLocked()) return
        val opId = activeWebDavOpId
        if (!commit) {
            activity.executeSafe(bgExecutor, "webdav.discard") {
                archive.discard(VaultArchive.SOURCE_WEBDAV)
                activity.dispatchEvent(
                    "onWebDavResult",
                    JSONObject().put("ok", true).put("opId", opId).put("cancelled", true).put("message", "已取消云端恢复").toString()
                )
            }
            return
        }
        activity.executeSafe(bgExecutor, "webdav.merge") {
            try {
                val merged = archive.merge(VaultArchive.SOURCE_WEBDAV)
                activity.dispatchEvent(
                    "onWebDavResult",
                    JSONObject()
                        .put("ok", true)
                        .put("opId", opId)
                        .put("merged", merged)
                        .put("message", "已安全合并 $merged 张云端卡片")
                        .toString()
                )
            } catch (e: Exception) {
                activity.dispatchEvent(
                    "onWebDavResult",
                    JSONObject()
                        .put("ok", false)
                        .put("opId", opId)
                        .put("message", e.message ?: "云端合并失败，本地数据未改动")
                        .toString()
                )
            }
        }
    }

    // --- v3.0.0 Pro Tools, Quick Tile, Desktop Shortcuts, M1 Dump SAF & HCE Sniffer ---

    @JavascriptInterface
    fun startProTool(toolName: String, paramsJson: String): Boolean {
        return nfcController.startProToolMode(toolName, paramsJson)
    }

    @JavascriptInterface
    fun stopProTool() {
        nfcController.stopProToolMode()
    }

    @JavascriptInterface
    fun pinCardShortcut(cardId: String, cardName: String, mode: String): Boolean {
        return activity.pinCardShortcut(cardId, cardName, mode)
    }

    @JavascriptInterface
    fun getQuickTileCardId(): String = store.getQuickTileCardId()

    @JavascriptInterface
    fun setQuickTileCardId(cardId: String) {
        store.setQuickTileCardId(cardId)
        nfcController.requestQuickTileUpdate()
        nfcController.pushHardwareStatus()
    }

    @JavascriptInterface
    fun exportMfdDump(dumpBase64: String, fileName: String) {
        activity.launchMfdExport(dumpBase64, fileName)
    }

    @JavascriptInterface
    fun importMfdDump() {
        activity.launchMfdImport()
    }

    @JavascriptInterface
    fun exportNtagBin(dumpBase64: String, fileName: String) {
        if (isAppLocked()) return
        activity.launchNtagBinExport(dumpBase64, fileName)
    }

    @JavascriptInterface
    fun importNtagBin() {
        if (isAppLocked()) return
        activity.launchNtagBinImport()
    }

    @JavascriptInterface
    fun exportSerialCsv(csvText: String, fileName: String) {
        if (isAppLocked()) return
        activity.launchSerialCsvExport(csvText, fileName)
    }

    @JavascriptInterface
    fun importSerialCsv() {
        if (isAppLocked()) return
        activity.launchSerialCsvImport()
    }

    @JavascriptInterface
    fun getHceApduLogs(): String = NdefHceService.getCapturedLogsJson()

    @JavascriptInterface
    fun clearHceApduLogs() {
        NdefHceService.clearCapturedLogs()
    }

    @JavascriptInterface
    fun isCustomApduEnabled(): Boolean = store.isCustomApduEnabled()

    @JavascriptInterface
    fun setCustomApduEnabled(enabled: Boolean) {
        store.setCustomApduEnabled(enabled)
    }

    @JavascriptInterface
    fun getCustomApduRules(): String = store.getCustomApduRulesJson()

    @JavascriptInterface
    fun saveCustomApduRules(rulesJson: String) {
        store.setCustomApduRulesJson(rulesJson)
    }

    @JavascriptInterface
    fun getCustomHceAids(): String = store.getCustomHceAidsJson()

    @JavascriptInterface
    fun setCustomHceAids(aidsJson: String): String {
        return nfcController.applyCustomHceAids(aidsJson).toString()
    }

    @JavascriptInterface
    fun fetchCoverImageAsync(url: String) {
        activity.executeSafe(bgExecutor, "bridge.bg") {
            val (fileName, err) = imageStore.fetchCoverFromUrl(url)
            val payload = JSONObject().apply {
                put("ok", fileName != null)
                put("fileName", fileName ?: "")
                put("error", err)
            }
            activity.dispatchEvent("onCoverFetched", payload.toString())
        }
    }

    @JavascriptInterface
    fun getM1KeyDictJson(): String {
        return JSONObject().apply {
            put("useDefaults", store.isM1UseDefaultKeys())
            put("defaultCount", MifareClassicEngine.defaultKeyCount)
            put("customKeys", JSONArray(store.getM1CustomKeysList()))
        }.toString()
    }

    @JavascriptInterface
    fun saveM1KeyDict(keysJson: String, useDefaults: Boolean): Boolean {
        val list = mutableListOf<String>()
        try {
            val arr = JSONArray(keysJson)
            for (i in 0 until arr.length()) {
                val k = arr.optString(i, "").trim()
                if (k.isNotEmpty()) list.add(k)
            }
        } catch (_: Exception) {
            return false
        }
        return store.setM1CustomKeys(list, useDefaults)
    }

    @JavascriptInterface
    fun importM1KeyDictFile() {
        activity.launchM1DictImport()
    }

    @JavascriptInterface
    fun exportM1KeyDictFile() {
        activity.launchM1DictExport()
    }

    @JavascriptInterface
    fun runAutomationStepsAsync(stepsJson: String, title: String) {
        AutomationEngine.executeStepsAsync(activity, stepsJson, title.ifBlank { "组合任务" }, bgExecutor) { res ->
            if (res.optBoolean("ok")) activity.hapticTickAsync(false)
            activity.dispatchEvent("onAutomationResult", res.toString())
        }
    }

    @JavascriptInterface
    fun requestWidgetUpdate() {
        WalletWidgetProvider.requestUpdate(activity.applicationContext)
    }

    companion object {
        private const val TAG = "VaultWebBridge"
    }
}
