package com.nfcvault.app

import java.util.concurrent.RejectedExecutionException
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.nfc.NfcAdapter
import android.nfc.Tag
import android.nfc.cardemulation.CardEmulation
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ExecutorService

/**
 * 统一 NFC 会话状态控制器：
 * 集中协调 读取 (READ)、写入/锁定 (WRITE)、前台/后台 HCE 模拟与系统 NFC 状态广播；
 * 全部 NFC Binder IPC 与前台保活同步均在专用单线程 nfcExecutor 串行执行并带路由去重与硬件状态守卫，
 * 空闲态前后台切换发出 0 次 NFC 底层 IPC，避免 Android 15+ 射频重轮询导致的贴纸二连触发。
 */
internal class NfcSessionController(
    private val activity: AppCompatActivity,
    private val store: VaultStore,
    private val bgExecutor: ExecutorService,
    private val nfcExecutor: ExecutorService,
    private val dispatchEvent: (String, String) -> Unit,
    private val hapticTick: (Boolean) -> Unit,
) : NfcAdapter.ReaderCallback {

    private val nfcAdapter: NfcAdapter? = NfcAdapter.getDefaultAdapter(activity)
    private val cardEmulation: CardEmulation? = nfcAdapter?.let { CardEmulation.getInstance(it) }

    @Volatile private var nfcMode: String = MODE_IDLE
    @Volatile private var pendingWriteBytes: ByteArray? = null
    @Volatile private var pendingWriteLabel: String = ""
    @Volatile private var pendingWriteSessionId: String = ""
    @Volatile private var pendingWriteExpectedTag: JSONObject? = null
    private var writeOpSeq: Long = 0L
    @Volatile private var proToolMode: String = ""
    @Volatile private var proToolParamsJson: String = "{}"
    @Volatile private var proToolSessionId: String = ""
    private var proToolSeq: Long = 0L
    private val readSessions = ReadSessionInterruptTracker()
    private val scanSessionId: String get() = readSessions.current()
    private var lastWriteStartId: String = ""
    @Volatile private var scanPurpose: String = ""
    private var scanSessionSeq: Long = 0L
    private var statusSeq: Long = 0L
    @Volatile private var readerModeActive: Boolean = false
    @Volatile private var listenOnlyActive: Boolean = false
    @Volatile private var preferredServiceActive: Boolean = false
    @Volatile private var currentRoutingKey: String = ""
    @Volatile private var lastTagUid: String = ""
    @Volatile private var lastTagAtMs: Long = 0L
    @Volatile private var justWrittenUid: String = ""
    @Volatile private var ignoreUntil: Long = 0L
    @Volatile private var postScanShieldUntil: Long = 0L
    @Volatile private var foreground: Boolean = false
    private val mainHandler = Handler(Looper.getMainLooper())

    private fun executeSafe(executor: ExecutorService, label: String, task: () -> Unit): Boolean {
        if (executor.isShutdown) return false
        return try {
            executor.execute(task)
            true
        } catch (e: RejectedExecutionException) {
            Log.w(TAG, "Executor rejected NFC task [$label]", e)
            false
        }
    }

    private val releaseShieldRunnable = Runnable {
        executeSafe(nfcExecutor, "nfc") {
            if (foreground && nfcMode == MODE_IDLE && store.getActiveHceCardId().isEmpty()) {
                syncNfcRoutingInternal(force = true)
            }
        }
    }
    @Volatile private var pageReady: Boolean = false
    @Volatile private var incomingTag: Tag? = null
    private var receiverRegistered: Boolean = false

    private val stateReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (!foreground || intent.action != NfcAdapter.ACTION_ADAPTER_STATE_CHANGED) return
            val state = intent.getIntExtra(NfcAdapter.EXTRA_ADAPTER_STATE, -1)
            if (state == NfcAdapter.STATE_ON && nfcAdapter?.isEnabled == true) {
                executeSafe(nfcExecutor, "nfc") {
                    syncNfcRoutingInternal(force = true)
                    pushHardwareStatus()
                }
            } else if (nfcAdapter?.isEnabled != true) {
                synchronized(this@NfcSessionController) {
                    cancelWrite()
                    clearProToolInternal()
                    clearReadSessionInternal()
                    nfcMode = MODE_IDLE
                    currentRoutingKey = ""
                    readerModeActive = false
                    listenOnlyActive = false
                    preferredServiceActive = false
                }
                pushHardwareStatus()
            }
        }
    }

    fun isNfcEnabled(): Boolean = nfcAdapter?.isEnabled == true

    fun onPageReady() {
        pageReady = true
        deliverIncoming()
        pushHardwareStatus()
    }

    fun onResume() {
        foreground = true
        currentRoutingKey = ""
        val filter = IntentFilter(NfcAdapter.ACTION_ADAPTER_STATE_CHANGED)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                activity.registerReceiver(stateReceiver, filter, Context.RECEIVER_EXPORTED)
            } else {
                @Suppress("UnspecifiedRegisterReceiverFlag")
                activity.registerReceiver(stateReceiver, filter)
            }
            receiverRegistered = true
        } catch (e: Exception) {
            Log.w(TAG, "Failed to register NFC state receiver", e)
        }

        deliverIncoming()
        NdefHceService.onTapCompleted = {
            hapticTick(false)
            dispatchEvent("onEmulationTapped", "{}")
        }
        NdefHceService.onApduStatus = { msg ->
            dispatchEvent("onApduStatus", JSONObject().put("message", msg).toString())
        }
        NdefHceService.onApduPacket = { packetJson ->
            dispatchEvent("onApduPacket", packetJson)
        }
        HceKeepAliveService.onStoppedFromNotification = {
            executeSafe(nfcExecutor, "nfc") {
                if (foreground) syncNfcRoutingInternal(force = true)
                pushHardwareStatus()
                dispatchEvent("onBackgroundStopped", "{}")
            }
        }
        HceKeepAliveService.onExternalHceStateChanged = {
            executeSafe(nfcExecutor, "nfc") {
                if (foreground) syncNfcRoutingInternal(force = true)
                pushHardwareStatus()
            }
        }
        executeSafe(nfcExecutor, "nfc") {
            HceKeepAliveService.sync(activity.applicationContext, store)
            syncNfcRoutingInternal(force = true)
            pushHardwareStatus()
        }
    }

    fun onPause() {
        foreground = false
        currentRoutingKey = ""
        postScanShieldUntil = 0L
        mainHandler.removeCallbacks(releaseShieldRunnable)
        if (receiverRegistered) {
            try {
                activity.unregisterReceiver(stateReceiver)
            } catch (e: Exception) {
                Log.w(TAG, "Failed to unregister NFC state receiver", e)
            }
            receiverRegistered = false
        }
        cancelWrite()
        clearProToolInternal()
        interruptReadSession("pause")
        NdefHceService.onTapCompleted = null
        NdefHceService.onApduStatus = null
        NdefHceService.onApduPacket = null
        // Only issue NFC teardown IPC if we actually enabled a hardware mode;
        // avoids forcing NfcService RF polling restart when idle (e.g., sticker launching Alipay).
        if (readerModeActive || listenOnlyActive || preferredServiceActive) {
            executeSafe(nfcExecutor, "nfc") {
                disableReaderModeIfActive()
                resetDiscoveryTechIfActive()
                unsetPreferredServiceIfActive()
            }
        }
    }

    fun onStopBackgroundCheck() {
        if (!store.isBackgroundEmulationEnabled() && !store.isTileKeepAliveActive()) {
            if (store.getActiveHceCardId().isNotEmpty()) {
                store.clearActiveHce()
                executeSafe(nfcExecutor, "nfc") { HceKeepAliveService.stop(activity.applicationContext) }
                dispatchEvent("onBackgroundStopped", "{}")
            }
        } else if (store.getActiveHceCardId().isNotEmpty()) {
            executeSafe(nfcExecutor, "nfc") { HceKeepAliveService.sync(activity.applicationContext, store) }
        }
    }

    fun syncKeepAliveAsync() {
        executeSafe(nfcExecutor, "nfc") {
            HceKeepAliveService.sync(activity.applicationContext, store)
        }
    }

    fun syncExternalStateOnFocus() {
        executeSafe(nfcExecutor, "nfc") {
            if (foreground) syncNfcRoutingInternal(force = true)
            pushHardwareStatus()
        }
    }

    fun onDestroy(isChangingConfigurations: Boolean = false) {
        HceKeepAliveService.onStoppedFromNotification = null
        HceKeepAliveService.onExternalHceStateChanged = null
        mainHandler.removeCallbacksAndMessages(null)
        if (!isChangingConfigurations && !store.isBackgroundEmulationEnabled() && !store.isTileKeepAliveActive()) {
            store.clearActiveHce()
            HceKeepAliveService.stop(activity.applicationContext)
        }
    }

    fun receiveTagIntent(intent: Intent) {
        if (intent.action !in setOf(
                NfcAdapter.ACTION_TECH_DISCOVERED,
                NfcAdapter.ACTION_NDEF_DISCOVERED,
                NfcAdapter.ACTION_TAG_DISCOVERED
            )
        ) return
        try {
            val tag: Tag? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(NfcAdapter.EXTRA_TAG, Tag::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra(NfcAdapter.EXTRA_TAG)
            }
            incomingTag = tag
        } catch (e: Exception) {
            Log.w(TAG, "Failed to extract Tag from intent", e)
        }
        deliverIncoming()
    }

    private fun deliverIncoming() {
        if (!pageReady || !foreground) return
        val tag = incomingTag ?: return
        incomingTag = null
        val uid = NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":")
        if (SystemClock.elapsedRealtime() < ignoreUntil && uid == justWrittenUid) return
        cancelWrite()
        interruptReadSession("incoming")
        nfcMode = MODE_IDLE
        executeSafe(nfcExecutor, "nfc") {
            syncNfcRoutingInternal()
            pushHardwareStatus()
        }
        executeSafe(bgExecutor, "bg") {
            val info = try {
                NdefCodec.inspectTag(tag)
            } catch (e: Exception) {
                Log.w(TAG, "inspectTag failed for incoming intent", e)
                null
            }
            dispatchEvent("onIncomingTag", info?.toString() ?: "{}")
        }
    }

    override fun onTagDiscovered(tag: Tag?) {
        if (tag == null) return
        val mode = nfcMode
        if (!foreground || (mode != MODE_READ && mode != MODE_WRITE && mode != MODE_PRO_TOOL)) return

        val uidHex = NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":")
        val now = SystemClock.elapsedRealtime()
        val debounceWindow = if (mode == MODE_WRITE) WRITE_DEBOUNCE_MS else READ_DEBOUNCE_MS
        if (uidHex.isNotEmpty() && uidHex == lastTagUid && (now - lastTagAtMs) < debounceWindow) {
            return
        }
        lastTagUid = uidHex
        lastTagAtMs = now

        when (mode) {
            MODE_PRO_TOOL -> handleProToolTag(tag, uidHex)
            MODE_WRITE -> handleWriteTag(tag, uidHex)
            MODE_READ -> handleReadTag(tag, uidHex)
        }
    }

    private fun handleProToolTag(tag: Tag, uidHex: String) {
        val opToolName: String
        val opParamsStr: String
        val opProSessionId: String
        synchronized(this) {
            if (!foreground || nfcMode != MODE_PRO_TOOL) return
            opToolName = proToolMode
            opParamsStr = proToolParamsJson
            opProSessionId = proToolSessionId
        }
        val toolName = opToolName
        val params = try { JSONObject(opParamsStr) } catch (_: Exception) { JSONObject() }

        if (toolName == "uid_auto") {
            val uidPayload = JSONObject().put("tool", "uid_auto").put("uid", uidHex)
            hapticTick(false)
            dispatchEvent("onUidAutoTag", uidPayload.toString())
            return
        }

        val result: JSONObject = when (toolName) {
            "ntag_dump" -> NtagHardwareEngine.dumpPages(tag, params.optString("password", ""))
            "ntag_write_page" -> NtagHardwareEngine.writePage(
                tag, params.optInt("page", -1), params.optString("hex", ""), params.optString("password", "")
            )
            "ntag_write_dump" -> NtagHardwareEngine.writeUserPagesDump(
                tag, params.optString("dumpBase64", ""), params.optString("password", "")
            )
            "ntag_set_pwd" -> NtagHardwareEngine.setPassword(
                tag, params.optString("newPassword", ""), params.optString("currentPassword", ""), params.optBoolean("protectRead", false)
            )
            "ntag_clear_pwd" -> NtagHardwareEngine.clearPassword(tag, params.optString("currentPassword", ""))
            "ntag_verify_pwd" -> NtagHardwareEngine.verifyPassword(tag, params.optString("password", ""))
            "tag_checkup" -> TagDiagnosticsEngine.runCheckup(tag)
            "m1_read" -> MifareClassicEngine.readDump(
                tag, params.optString("keys", ""), store.getM1CustomKeysList(), store.isM1UseDefaultKeys()
            )
            "m1_write_cuid" -> MifareClassicEngine.writeCuidBlock0(
                tag, params.optString("uid", ""), params.optString("keys", ""), store.getM1CustomKeysList(), store.isM1UseDefaultKeys()
            )
            "m1_write_dump" -> MifareClassicEngine.writeDump(
                tag, params.optString("dumpBase64", ""), params.optBoolean("writeBlock0", false),
                params.optString("keys", ""), store.getM1CustomKeysList(), store.isM1UseDefaultKeys()
            )
            "transit_read" -> TransitCardReader.readCard(tag)
            "raw_apdu" -> RawApduEngine.executeScript(
                tag, params.optString("protocol", "isodep"), params.optString("commands", "")
            )
            else -> HexUtils.failJson("未知工具模式：$toolName")
        }
        result.put("tool", toolName)
        if (opProSessionId.isNotEmpty()) result.put("proSessionId", opProSessionId)

        val ok = result.optBoolean("ok")
        if (!ok) lastTagAtMs = 0L
        justWrittenUid = uidHex
        ignoreUntil = SystemClock.elapsedRealtime() + READ_DEBOUNCE_MS
        postScanShieldUntil = SystemClock.elapsedRealtime() + POST_SCAN_SHIELD_MS

        synchronized(this) {
            if (nfcMode == MODE_PRO_TOOL && proToolMode == toolName && proToolSessionId == opProSessionId) {
                clearProToolInternal()
            }
        }
        dispatchEvent("onProToolResult", result.toString())
        executeSafe(nfcExecutor, "nfc") {
            hapticTick(ok)
            syncNfcRoutingInternal()
            pushHardwareStatus()
        }
    }

    private fun handleWriteTag(tag: Tag, uidHex: String) {
        val opBytes: ByteArray?
        val opLabel: String
        val opSessionId: String
        val opExpectedTag: JSONObject?
        val opId: Long
        synchronized(this) {
            if (!foreground || nfcMode != MODE_WRITE) return
            opBytes = pendingWriteBytes ?: return
            opLabel = pendingWriteLabel
            opSessionId = pendingWriteSessionId
            opExpectedTag = pendingWriteExpectedTag
            opId = ++writeOpSeq
            if (opLabel != "batch") cancelWrite()
        }
        val bytes = opBytes ?: return
        val result = NdefCodec.writeNdefToTag(tag, bytes, opLabel, opExpectedTag)
        justWrittenUid = uidHex
        ignoreUntil = SystemClock.elapsedRealtime() + WRITE_DEBOUNCE_MS
        postScanShieldUntil = SystemClock.elapsedRealtime() + POST_SCAN_SHIELD_MS
        result.put("label", opLabel)
        result.put("opId", opId)
        if (opSessionId.isNotEmpty()) result.put("sessionId", opSessionId)
        if (!result.optBoolean("ok")) {
            if (!result.optBoolean("written")) lastTagAtMs = 0L
            if (opLabel == "batch") {
                synchronized(this) {
                    if (nfcMode == MODE_WRITE && pendingWriteSessionId == opSessionId) {
                        cancelWrite()
                    }
                }
            }
        }
        val ok = result.optBoolean("ok")
        dispatchEvent("onTagWritten", result.toString())
        executeSafe(nfcExecutor, "nfc") {
            hapticTick(ok)
            if (nfcMode != MODE_WRITE) syncNfcRoutingInternal()
            pushHardwareStatus()
        }
    }

    private fun handleReadTag(tag: Tag, uidHex: String) {
        val opScanSid: String
        val opScanPurpose: String
        synchronized(this) {
            if (!foreground || nfcMode != MODE_READ) return
            opScanSid = scanSessionId
            opScanPurpose = scanPurpose
        }
        justWrittenUid = uidHex
        ignoreUntil = SystemClock.elapsedRealtime() + READ_DEBOUNCE_MS
        postScanShieldUntil = SystemClock.elapsedRealtime() + POST_SCAN_SHIELD_MS
        val inspected = NdefCodec.inspectTag(tag)
        synchronized(this) {
            if (!foreground || nfcMode != MODE_READ || scanSessionId != opScanSid) return
        }
        if (opScanSid.isNotEmpty()) inspected.put("scanSessionId", opScanSid)
        if (opScanPurpose.isNotEmpty()) inspected.put("scanPurpose", opScanPurpose)
        hapticTick(false)
        dispatchEvent("onTagScanned", inspected.toString())
    }

    @Synchronized
    fun cancelWrite() {
        if (nfcMode == MODE_WRITE) nfcMode = MODE_IDLE
        pendingWriteBytes = null
        pendingWriteLabel = ""
        pendingWriteSessionId = ""
        pendingWriteExpectedTag = null
    }

    private fun clearReadSessionInternal() {
        finishReadSession(null)
    }

    @Synchronized
    private fun finishReadSession(reason: String?): String? {
        if (nfcMode == MODE_READ) nfcMode = MODE_IDLE
        scanPurpose = ""
        return readSessions.clearAndBuildInterruptEvent(reason)
    }

    private fun interruptReadSession(reason: String) {
        val payload = finishReadSession(reason) ?: return
        dispatchEvent("onReadInterrupted", payload)
    }

    @Synchronized
    private fun clearProToolInternal() {
        if (nfcMode == MODE_PRO_TOOL) nfcMode = MODE_IDLE
        proToolMode = ""
        proToolParamsJson = "{}"
        proToolSessionId = ""
    }

    fun startProToolMode(toolName: String, paramsJson: String): Boolean {
        if (!foreground || nfcAdapter?.isEnabled != true) return false
        if (toolName.isBlank()) return false
        mainHandler.removeCallbacks(releaseShieldRunnable)
        postScanShieldUntil = 0L
        val incomingSid = extractProSessionId(paramsJson)
        synchronized(this) {
            if (!foreground || !nfcAdapter.isEnabled) return false
            lastTagUid = ""
            lastTagAtMs = 0L
            cancelWrite()
            clearReadSessionInternal()
            proToolMode = toolName
            proToolParamsJson = paramsJson.ifBlank { "{}" }
            proToolSessionId = incomingSid.ifBlank { "nat_pro_${++proToolSeq}" }
            nfcMode = MODE_PRO_TOOL
        }
        executeSafe(nfcExecutor, "nfc") {
            syncNfcRoutingInternal()
            pushHardwareStatus()
        }
        return true
    }

    fun stopProToolMode() {
        synchronized(this) {
            lastTagUid = ""
            lastTagAtMs = 0L
            clearProToolInternal()
        }
        executeSafe(nfcExecutor, "nfc") {
            syncNfcRoutingInternal()
            pushHardwareStatus()
        }
    }

    fun applyCustomHceAids(aidsJson: String): JSONObject {
        val ce = cardEmulation
        val component = ComponentName(activity, NdefHceService::class.java)
        return applyCustomHceAidsWith(
            aidsJson = aidsJson,
            hasHce = ce != null,
            registerAids = { merged -> ce?.registerAidsForService(component, CardEmulation.CATEGORY_OTHER, merged) == true },
            removeAids = { ce?.removeAidsForService(component, CardEmulation.CATEGORY_OTHER) == true },
            persistAids = { json -> store.setCustomHceAidsJson(json) },
        )
    }

    fun requestQuickTileUpdate() {
        NfcQuickTileService.requestTileRefresh(activity.applicationContext)
    }

    fun setScanMode(enabled: Boolean) {
        if (enabled) {
            startScanSession("", "read")
        } else {
            stopScanSession("")
        }
    }

    fun startScanSession(sessionId: String, purpose: String = "read"): Boolean {
        if (!foreground || nfcAdapter?.isEnabled != true) return false
        mainHandler.removeCallbacks(releaseShieldRunnable)
        postScanShieldUntil = 0L
        synchronized(this) {
            if (!foreground || !nfcAdapter.isEnabled) return false
            lastTagUid = ""
            lastTagAtMs = 0L
            cancelWrite()
            clearProToolInternal()
            readSessions.start(sessionId.ifBlank { "nat_scan_${++scanSessionSeq}" })
            scanPurpose = purpose.ifBlank { "read" }
            nfcMode = MODE_READ
        }
        executeSafe(nfcExecutor, "nfc") {
            syncNfcRoutingInternal()
            pushHardwareStatus()
        }
        return true
    }

    fun stopScanSession(expectedSessionId: String = "") {
        synchronized(this) {
            if (expectedSessionId.isNotEmpty() && scanSessionId.isNotEmpty() && scanSessionId != expectedSessionId) {
                return
            }
            lastTagUid = ""
            lastTagAtMs = 0L
            clearReadSessionInternal()
        }
        executeSafe(nfcExecutor, "nfc") {
            syncNfcRoutingInternal()
            pushHardwareStatus()
        }
    }

    fun startWriteMode(
        ndefBase64: String,
        label: String,
        sessionId: String = "",
        expectedTagJson: String = ""
    ): Boolean {
        if (!foreground || nfcAdapter?.isEnabled != true) return false
        val decoded = try {
            if (ndefBase64.isBlank()) null else Base64.decode(ndefBase64, Base64.DEFAULT)
        } catch (_: Exception) {
            null
        }
        if (decoded == null || decoded.isEmpty()) return false
        if (label !in setOf("write", "batch", "wipe", "format", "lock")) return false
        if (label in setOf("wipe", "format", "lock") && !decoded.contentEquals(NdefCodec.buildEmptyMessage())) {
            return false
        }
        val expectedObj = if (expectedTagJson.isNotBlank()) {
            try {
                val parsed = JSONObject(expectedTagJson)
                if (parsed.length() == 0) return false
                parsed
            } catch (_: Exception) {
                return false
            }
        } else {
            null
        }
        mainHandler.removeCallbacks(releaseShieldRunnable)
        postScanShieldUntil = 0L
        synchronized(this) {
            if (!foreground || !nfcAdapter.isEnabled) return false
            lastTagUid = ""
            lastTagAtMs = 0L
            clearProToolInternal()
            clearReadSessionInternal()
            pendingWriteBytes = decoded
            pendingWriteLabel = label
            pendingWriteSessionId = sessionId
            if (sessionId.startsWith("ws_")) lastWriteStartId = sessionId
            pendingWriteExpectedTag = expectedObj
            nfcMode = MODE_WRITE
        }
        executeSafe(nfcExecutor, "nfc") {
            syncNfcRoutingInternal()
            pushHardwareStatus()
        }
        return true
    }

    fun stopWriteMode(expectedSessionId: String = "") {
        synchronized(this) {
            if (expectedSessionId.isNotEmpty() && pendingWriteSessionId.isNotEmpty() && pendingWriteSessionId != expectedSessionId) {
                return
            }
            lastTagUid = ""
            lastTagAtMs = 0L
            cancelWrite()
        }
        executeSafe(nfcExecutor, "nfc") {
            syncNfcRoutingInternal()
            pushHardwareStatus()
        }
    }

    fun activateHceCard(cardId: String, cardName: String, ndefBase64: String): Boolean {
        if (ndefBase64.isEmpty()) return false
        mainHandler.removeCallbacks(releaseShieldRunnable)
        postScanShieldUntil = 0L
        val interruptedReadEvent: String?
        synchronized(this) {
            cancelWrite()
            clearProToolInternal()
            interruptedReadEvent = finishReadSession("hce")
            nfcMode = MODE_IDLE
        }
        interruptedReadEvent?.let { dispatchEvent("onReadInterrupted", it) }
        store.setTileKeepAliveActive(false)
        store.setActiveHceCard(cardId, ndefBase64, cardName)
        requestQuickTileUpdate()
        WalletWidgetProvider.requestUpdate(activity.applicationContext)
        executeSafe(nfcExecutor, "nfc") {
            HceKeepAliveService.sync(activity.applicationContext, store)
            syncNfcRoutingInternal()
            pushHardwareStatus()
        }
        return true
    }

    fun stopHceEmulation() {
        store.clearActiveHce()
        requestQuickTileUpdate()
        WalletWidgetProvider.requestUpdate(activity.applicationContext)
        executeSafe(nfcExecutor, "nfc") {
            HceKeepAliveService.stop(activity.applicationContext)
            syncNfcRoutingInternal()
            pushHardwareStatus()
        }
    }

    fun setBackgroundEmulation(enabled: Boolean) {
        store.setBackgroundEmulationEnabled(enabled)
        if (!enabled) {
            store.setTileKeepAliveActive(false)
        }
        executeSafe(nfcExecutor, "nfc") {
            HceKeepAliveService.sync(activity.applicationContext, store)
        }
    }

    private fun syncNfcRoutingInternal(force: Boolean = false) {
        val adapter = nfcAdapter ?: return
        if (!foreground || activity.isFinishing || activity.isDestroyed || !adapter.isEnabled) return

        val skipNdef = shouldSkipNdefCheck(nfcMode, scanPurpose, proToolMode)
        val desiredKey = when {
            nfcMode == MODE_READ || nfcMode == MODE_WRITE || nfcMode == MODE_PRO_TOOL ->
                if (skipNdef) ROUTING_READER_SKIP_NDEF else ROUTING_READER
            store.getActiveHceCardId().isNotEmpty() -> "hce"
            else -> "idle"
        }
        // Skip redundant NFC Binder IPC when hardware routing mode is unchanged
        // (e.g., switching HCE card A -> card B updates VaultStore payload instantly)
        if (!force && desiredKey == currentRoutingKey) return

        val isReaderDesired = isReaderRoutingKey(desiredKey)
        if (isReaderDesired) {
            resetDiscoveryTechIfActive()
            unsetPreferredServiceIfActive()
            if (!readerModeActive || currentRoutingKey != desiredKey || force) {
                val flags = resolveReaderFlags(skipNdef)
                val extras = Bundle().apply {
                    putInt(NfcAdapter.EXTRA_READER_PRESENCE_CHECK_DELAY, 1500)
                }
                try {
                    adapter.enableReaderMode(activity, this, flags, extras)
                    readerModeActive = true
                    currentRoutingKey = desiredKey
                } catch (e: Exception) {
                    Log.w(TAG, "enableReaderMode failed", e)
                    val failedPayload = JSONObject()
                    synchronized(this) {
                        failedPayload.put("mode", nfcMode)
                        if (pendingWriteLabel.isNotEmpty()) failedPayload.put("writeLabel", pendingWriteLabel)
                        if (pendingWriteSessionId.isNotEmpty()) failedPayload.put("writeSessionId", pendingWriteSessionId)
                        if (proToolMode.isNotEmpty()) failedPayload.put("proTool", proToolMode)
                        if (proToolSessionId.isNotEmpty()) failedPayload.put("proSessionId", proToolSessionId)
                        if (scanSessionId.isNotEmpty()) failedPayload.put("scanSessionId", scanSessionId)
                    }
                    readerModeActive = false
                    cancelWrite()
                    clearProToolInternal()
                    clearReadSessionInternal()
                    nfcMode = MODE_IDLE
                    currentRoutingKey = ""
                    pushHardwareStatus()
                    dispatchEvent("onReaderUnavailable", failedPayload.toString())
                }
            } else {
                currentRoutingKey = desiredKey
            }
        } else {
            // Brief post-scan/post-write shield: if transitioning reader -> idle immediately after
            // reading/writing a tag, keep silent ReaderMode active (onTagDiscovered is a no-op in
            // MODE_IDLE) until the user lifts the sticker, preventing accidental system app jumps.
            if (desiredKey == "idle" && isReaderRoutingKey(currentRoutingKey)) {
                val remainMs = postScanShieldUntil - SystemClock.elapsedRealtime()
                if (remainMs > 60L) {
                    mainHandler.removeCallbacks(releaseShieldRunnable)
                    mainHandler.postDelayed(releaseShieldRunnable, remainMs)
                    return
                }
            }
            mainHandler.removeCallbacks(releaseShieldRunnable)
            postScanShieldUntil = 0L

            disableReaderModeIfActive()

            if (desiredKey == "hce") {
                if (!preferredServiceActive || force) {
                    try {
                        val component = ComponentName(activity, NdefHceService::class.java)
                        cardEmulation?.setPreferredService(activity, component)
                        preferredServiceActive = true
                    } catch (e: Exception) {
                        Log.w(TAG, "setPreferredService failed", e)
                        preferredServiceActive = false
                    }
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM && (!listenOnlyActive || force)) {
                    try {
                        adapter.setDiscoveryTechnology(
                            activity,
                            NfcAdapter.FLAG_READER_DISABLE,
                            NfcAdapter.FLAG_LISTEN_KEEP
                        )
                        listenOnlyActive = true
                    } catch (e: Exception) {
                        Log.w(TAG, "setDiscoveryTechnology listen-only failed", e)
                        listenOnlyActive = false
                    }
                }
                currentRoutingKey = "hce"
            } else {
                // Idle: tear down only previously enabled modes; if already clean, issues ZERO NFC IPC.
                resetDiscoveryTechIfActive()
                unsetPreferredServiceIfActive()
                currentRoutingKey = "idle"
            }
        }
    }

    fun pushHardwareStatus() {
        val seq: Long
        val modeSnap: String
        val scanSidSnap: String
        val readStartSnap: String
        val writeStartSnap: String
        val writeLabelSnap: String
        val writeSidSnap: String
        val proModeSnap: String
        synchronized(this) {
            seq = ++statusSeq
            modeSnap = nfcMode
            scanSidSnap = scanSessionId
            readStartSnap = readSessions.lastStarted
            writeStartSnap = lastWriteStartId
            writeLabelSnap = pendingWriteLabel
            writeSidSnap = pendingWriteSessionId
            proModeSnap = proToolMode
        }
        val status = JSONObject().apply {
            put("statusSeq", seq)
            // Retain accepted IDs across idle, even when a job finishes before its first snapshot.
            put("lastReadStartId", readStartSnap)
            put("lastWriteStartId", writeStartSnap)
            put("nfcSupported", nfcAdapter != null)
            put("nfcEnabled", nfcAdapter?.isEnabled == true)
            put("nfcMode", modeSnap)
            put("scanMode", modeSnap == MODE_READ)
            if (modeSnap == MODE_READ && scanSidSnap.isNotEmpty()) {
                put("scanSessionId", scanSidSnap)
            }
            put("writeMode", modeSnap == MODE_WRITE)
            put("writeLabel", writeLabelSnap)
            put("writeSessionId", writeSidSnap)
            put("activeHceId", store.getActiveHceCardId())
            put("activeRootCardId", store.getActiveRootCardId())
            put("activeRootUid", store.getActiveRootUid())
            put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}")
            put("androidSdk", Build.VERSION.SDK_INT)
            put("listenOnly", listenOnlyActive)
            put("backgroundEmulation", store.isBackgroundEmulationEnabled())
            put("proToolMode", proModeSnap)
            put("quickTileCardId", store.getQuickTileCardId())
        }
        dispatchEvent("onHardwareStatus", status.toString())
    }

    private fun resetDiscoveryTechIfActive() {
        if (!listenOnlyActive) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            try {
                nfcAdapter?.resetDiscoveryTechnology(activity)
            } catch (e: Exception) {
                Log.w(TAG, "resetDiscoveryTechnology failed", e)
            }
        }
        listenOnlyActive = false
    }

    private fun unsetPreferredServiceIfActive() {
        if (!preferredServiceActive) return
        try {
            cardEmulation?.unsetPreferredService(activity)
        } catch (e: Exception) {
            Log.w(TAG, "unsetPreferredService failed", e)
        }
        preferredServiceActive = false
    }

    private fun disableReaderModeIfActive() {
        if (!readerModeActive) return
        try {
            nfcAdapter?.disableReaderMode(activity)
        } catch (e: Exception) {
            Log.w(TAG, "disableReaderMode failed", e)
        }
        readerModeActive = false
    }

    internal class ReadSessionInterruptTracker {
        private var activeSessionId: String = ""
        @Volatile
        var lastStarted: String = ""
            private set

        @Synchronized
        fun start(sessionId: String) {
            activeSessionId = sessionId.trim()
            lastStarted = activeSessionId
        }

        @Synchronized
        fun clearAndBuildInterruptEvent(reason: String?): String? {
            val previous = activeSessionId
            activeSessionId = ""
            return if (reason == null) null else buildReadInterruptedEventJson(previous, reason)
        }

        @Synchronized
        fun current(): String = activeSessionId
    }

    companion object {
        internal fun extractProSessionId(paramsJson: String): String = try {
            val obj = JSONObject(paramsJson.ifBlank { "{}" })
            obj.optString("proSessionId", "").ifBlank { obj.optString("__proSessionId", "") }.trim()
        } catch (_: Exception) {
            ""
        }

        internal fun buildReadInterruptedEventJson(previousSessionId: String, reason: String): String? {
            val sid = previousSessionId.trim()
            if (sid.isEmpty()) return null
            return JSONObject()
                .put("scanSessionId", sid)
                .put("reason", reason)
                .toString()
        }

        private const val TAG = "NfcSessionController"
        private const val MAX_CUSTOM_HCE_AIDS = 64

        internal fun applyCustomHceAidsWith(
            aidsJson: String,
            hasHce: Boolean,
            registerAids: (List<String>) -> Boolean,
            removeAids: () -> Boolean,
            persistAids: (String) -> Unit,
        ): JSONObject {
            val arr = try {
                JSONArray(aidsJson)
            } catch (_: Exception) {
                return JSONObject().put("ok", false).put("message", "自定义 AID 参数 JSON 格式无效，原配置未改动")
            }
            if (arr.length() > MAX_CUSTOM_HCE_AIDS) {
                return JSONObject().put("ok", false).put("message", "自定义 AID 数量超过 $MAX_CUSTOM_HCE_AIDS 个上限")
            }
            val cleanAids = linkedSetOf<String>()
            for (i in 0 until arr.length()) {
                val elem = arr.opt(i)
                if (elem !is String) {
                    return JSONObject().put("ok", false).put("message", "第 ${i + 1} 条 AID 格式无效（须为字符串），原配置未改动")
                }
                val rawItem = elem.trim()
                if (rawItem.isEmpty()) continue
                val clean = NdefHceService.parseStrictHexBytesString(rawItem)
                    ?: return JSONObject().put("ok", false).put("message", "第 ${i + 1} 条 AID 包含非法字符或奇数位，原配置未改动")
                if (clean.length !in 10..32) {
                    return JSONObject().put("ok", false).put("message", "第 ${i + 1} 条 AID 长度须为 5–16 字节（10–32 位十六进制），原配置未改动")
                }
                cleanAids.add(clean)
            }
            if (!hasHce) {
                return JSONObject().put("ok", false).put("message", "当前设备不支持 HCE")
            }
            val aidList = cleanAids.toList()
            return try {
                val ok = if (aidList.isEmpty()) {
                    removeAids()
                } else {
                    // Always keep standard NDEF Type 4 AIDs registered alongside custom AIDs
                    val merged = linkedSetOf("D2760000850101", "D2760000850100")
                    merged.addAll(aidList)
                    registerAids(merged.toList())
                }
                if (ok) {
                    persistAids(JSONArray(aidList).toString())
                }
                JSONObject().apply {
                    put("ok", ok)
                    put("count", aidList.size)
                    put("message", if (ok) {
                        if (aidList.isEmpty()) "已清除自定义 AID，恢复默认 NDEF" else "已动态注册 ${aidList.size} 个自定义 AID"
                    } else "系统拒绝注册部分自定义 AID（可能与系统钱包冲突），原配置未改动")
                }
            } catch (e: Exception) {
                JSONObject().put("ok", false).put("message", "注册自定义 AID 失败：${e.message ?: "权限或格式受限"}")
            }
        }
        internal const val MODE_IDLE = "idle"
        internal const val MODE_READ = "read"
        internal const val MODE_WRITE = "write"
        internal const val MODE_PRO_TOOL = "pro"
        internal const val SCAN_PURPOSE_READ = "read"
        internal const val SCAN_PURPOSE_READ_UID = "read_uid"
        private const val ROUTING_READER = "reader"
        private const val ROUTING_READER_SKIP_NDEF = "reader_skip_ndef"

        internal val SKIP_NDEF_PRO_TOOLS: Set<String> = setOf(
            "uid_auto",
            "m1_read",
            "m1_write_cuid",
            "m1_write_dump",
            "ntag_dump",
            "ntag_write_page",
            "ntag_write_dump",
            "ntag_set_pwd",
            "ntag_clear_pwd",
            "ntag_verify_pwd",
            "transit_read",
            "raw_apdu",
        )

        internal fun isReaderRoutingKey(key: String): Boolean =
            key == ROUTING_READER || key == ROUTING_READER_SKIP_NDEF

        internal fun shouldSkipNdefCheck(nfcMode: String, scanPurpose: String, proToolMode: String): Boolean =
            when (nfcMode) {
                MODE_READ -> scanPurpose == SCAN_PURPOSE_READ_UID
                MODE_PRO_TOOL -> proToolMode in SKIP_NDEF_PRO_TOOLS
                else -> false
            }

        internal fun resolveReaderFlags(skipNdefCheck: Boolean): Int {
            val base = NfcAdapter.FLAG_READER_NFC_A or
                NfcAdapter.FLAG_READER_NFC_B or
                NfcAdapter.FLAG_READER_NFC_F or
                NfcAdapter.FLAG_READER_NFC_V or
                NfcAdapter.FLAG_READER_NO_PLATFORM_SOUNDS
            return if (skipNdefCheck) base or NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK else base
        }
        private const val READ_DEBOUNCE_MS = 1800L
        private const val WRITE_DEBOUNCE_MS = 2400L
        private const val POST_SCAN_SHIELD_MS = 1800L
    }
}
