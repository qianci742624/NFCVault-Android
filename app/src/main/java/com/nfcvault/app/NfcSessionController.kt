package com.nfcvault.app

import android.app.PendingIntent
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
import org.json.JSONObject
import java.util.concurrent.ExecutorService

/**
 * 统一 NFC 会话状态控制器：
 * 集中协调 读取 (READ)、写入/锁定 (WRITE)、前台/后台 HCE 模拟与系统 NFC 状态广播；
 * 全部 NFC Binder IPC 与前台保活同步均在专用单线程 nfcExecutor 串行执行并带路由去重，
 * 彻底消除 UI 主线程掉帧与状态冲突。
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
    private val foregroundPendingIntent: PendingIntent = run {
        val nfcIntent = Intent(activity, activity.javaClass).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val piFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        PendingIntent.getActivity(activity, 0, nfcIntent, piFlags)
    }

    @Volatile private var nfcMode: String = MODE_IDLE
    @Volatile private var pendingWriteBytes: ByteArray? = null
    @Volatile private var pendingWriteLabel: String = ""
    @Volatile private var listenOnlyActive: Boolean = false
    @Volatile private var currentRoutingKey: String = ""
    @Volatile private var lastTagUid: String = ""
    @Volatile private var lastTagAtMs: Long = 0L
    @Volatile private var justWrittenUid: String = ""
    @Volatile private var ignoreUntil: Long = 0L
    @Volatile private var postScanShieldUntil: Long = 0L
    @Volatile private var foreground: Boolean = false
    private val mainHandler = Handler(Looper.getMainLooper())
    private val releaseShieldRunnable = Runnable {
        nfcExecutor.execute {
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
                nfcExecutor.execute {
                    syncNfcRoutingInternal(force = true)
                    pushHardwareStatus()
                }
            } else if (nfcAdapter?.isEnabled != true) {
                cancelWrite()
                nfcMode = MODE_IDLE
                currentRoutingKey = ""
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
            nfcExecutor.execute { hapticTick(false) }
            dispatchEvent("onEmulationTapped", "{}")
        }
        NdefHceService.onApduStatus = { msg ->
            dispatchEvent("onApduStatus", JSONObject().put("message", msg).toString())
        }
        HceKeepAliveService.onStoppedFromNotification = {
            nfcExecutor.execute {
                if (foreground) syncNfcRoutingInternal(force = true)
                pushHardwareStatus()
                dispatchEvent("onBackgroundStopped", "{}")
            }
        }
        nfcExecutor.execute {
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
        NdefHceService.onTapCompleted = null
        NdefHceService.onApduStatus = null
        nfcExecutor.execute {
            disableReaderModeInternal()
            disableForegroundDispatchInternal()
            resetDiscoveryTechSafe()
            try {
                cardEmulation?.unsetPreferredService(activity)
            } catch (e: Exception) {
                Log.w(TAG, "unsetPreferredService failed on pause", e)
            }
        }
    }

    fun onStopBackgroundCheck() {
        if (!store.isBackgroundEmulationEnabled()) {
            if (store.getActiveHceCardId().isNotEmpty()) {
                store.clearActiveHce()
                nfcExecutor.execute { HceKeepAliveService.stop(activity.applicationContext) }
                dispatchEvent("onBackgroundStopped", "{}")
            }
        } else if (store.getActiveHceCardId().isNotEmpty()) {
            nfcExecutor.execute { HceKeepAliveService.sync(activity.applicationContext, store) }
        }
    }

    fun syncKeepAliveAsync() {
        nfcExecutor.execute {
            HceKeepAliveService.sync(activity.applicationContext, store)
        }
    }

    fun onDestroy(isChangingConfigurations: Boolean = false) {
        HceKeepAliveService.onStoppedFromNotification = null
        if (!isChangingConfigurations && !store.isBackgroundEmulationEnabled()) {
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
        nfcMode = MODE_IDLE
        nfcExecutor.execute {
            syncNfcRoutingInternal()
            pushHardwareStatus()
        }
        bgExecutor.execute {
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
        if (!foreground || (mode != MODE_READ && mode != MODE_WRITE)) return

        val uidHex = NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":")
        val now = System.currentTimeMillis()
        val debounceWindow = if (mode == MODE_WRITE) WRITE_DEBOUNCE_MS else READ_DEBOUNCE_MS
        if (uidHex.isNotEmpty() && uidHex == lastTagUid && (now - lastTagAtMs) < debounceWindow) {
            return
        }
        lastTagUid = uidHex
        lastTagAtMs = now

        if (mode == MODE_WRITE) {
            val (bytes, label) = synchronized(this) {
                if (!foreground || nfcMode != MODE_WRITE) return
                val pending = pendingWriteBytes ?: return
                val opLabel = pendingWriteLabel
                if (opLabel != "batch") cancelWrite()
                pending to opLabel
            }
            val result = NdefCodec.writeNdefToTag(tag, bytes, label)
            justWrittenUid = uidHex
            ignoreUntil = SystemClock.elapsedRealtime() + WRITE_DEBOUNCE_MS
            postScanShieldUntil = SystemClock.elapsedRealtime() + POST_SCAN_SHIELD_MS
            result.put("label", label)
            if (!result.optBoolean("ok")) {
                if (!result.optBoolean("written")) lastTagAtMs = 0L
                if (label == "batch") cancelWrite()
            }
            val ok = result.optBoolean("ok")
            nfcExecutor.execute {
                hapticTick(ok)
                if (nfcMode != MODE_WRITE) syncNfcRoutingInternal()
                pushHardwareStatus()
            }
            dispatchEvent("onTagWritten", result.toString())
            return
        }

        // MODE_READ: record brief shield window so lifting the sticker never triggers system jump
        justWrittenUid = uidHex
        ignoreUntil = SystemClock.elapsedRealtime() + READ_DEBOUNCE_MS
        postScanShieldUntil = SystemClock.elapsedRealtime() + POST_SCAN_SHIELD_MS
        val inspected = NdefCodec.inspectTag(tag)
        nfcExecutor.execute { hapticTick(false) }
        dispatchEvent("onTagScanned", inspected.toString())
    }

    @Synchronized
    fun cancelWrite() {
        if (nfcMode == MODE_WRITE) nfcMode = MODE_IDLE
        pendingWriteBytes = null
        pendingWriteLabel = ""
    }

    fun setScanMode(enabled: Boolean) {
        if (enabled) {
            mainHandler.removeCallbacks(releaseShieldRunnable)
            postScanShieldUntil = 0L
        }
        synchronized(this) {
            lastTagUid = ""
            lastTagAtMs = 0L
            cancelWrite()
            nfcMode = if (enabled) MODE_READ else MODE_IDLE
        }
        nfcExecutor.execute {
            syncNfcRoutingInternal()
            pushHardwareStatus()
        }
    }

    fun startWriteMode(ndefBase64: String, label: String): Boolean {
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
        mainHandler.removeCallbacks(releaseShieldRunnable)
        postScanShieldUntil = 0L
        synchronized(this) {
            if (!foreground) return false
            lastTagUid = ""
            lastTagAtMs = 0L
            pendingWriteBytes = decoded
            pendingWriteLabel = label
            nfcMode = MODE_WRITE
        }
        nfcExecutor.execute {
            syncNfcRoutingInternal()
            pushHardwareStatus()
        }
        return true
    }

    fun stopWriteMode() {
        synchronized(this) {
            lastTagUid = ""
            lastTagAtMs = 0L
            cancelWrite()
        }
        nfcExecutor.execute {
            syncNfcRoutingInternal()
            pushHardwareStatus()
        }
    }

    fun activateHceCard(cardId: String, cardName: String, ndefBase64: String): Boolean {
        if (ndefBase64.isEmpty()) return false
        mainHandler.removeCallbacks(releaseShieldRunnable)
        postScanShieldUntil = 0L
        synchronized(this) {
            cancelWrite()
            nfcMode = MODE_IDLE
        }
        store.setActiveHceCard(cardId, ndefBase64, cardName)
        nfcExecutor.execute {
            HceKeepAliveService.sync(activity.applicationContext, store)
            syncNfcRoutingInternal()
            pushHardwareStatus()
        }
        return true
    }

    fun stopHceEmulation() {
        store.clearActiveHce()
        nfcExecutor.execute {
            HceKeepAliveService.stop(activity.applicationContext)
            syncNfcRoutingInternal()
            pushHardwareStatus()
        }
    }

    fun setBackgroundEmulation(enabled: Boolean) {
        store.setBackgroundEmulationEnabled(enabled)
        nfcExecutor.execute {
            if (enabled) {
                HceKeepAliveService.sync(activity.applicationContext, store)
            } else {
                HceKeepAliveService.stop(activity.applicationContext)
            }
        }
    }

    private fun syncNfcRoutingInternal(force: Boolean = false) {
        val adapter = nfcAdapter ?: return
        if (!foreground || activity.isFinishing || activity.isDestroyed || !adapter.isEnabled) return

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
                cardEmulation?.unsetPreferredService(activity)
            } catch (e: Exception) {
                Log.w(TAG, "unsetPreferredService failed", e)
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
                adapter.enableReaderMode(activity, this, flags, extras)
                currentRoutingKey = "reader"
            } catch (e: Exception) {
                Log.w(TAG, "enableReaderMode failed", e)
                cancelWrite()
                nfcMode = MODE_IDLE
                currentRoutingKey = ""
                dispatchEvent("onReaderUnavailable", "{}")
            }
        } else {
            // Brief post-scan/post-write shield: if transitioning reader -> idle immediately after
            // reading/writing a tag, keep silent ReaderMode active (onTagDiscovered is a no-op in
            // MODE_IDLE) until the user lifts the sticker, preventing accidental system app jumps.
            if (desiredKey == "idle" && currentRoutingKey == "reader") {
                val remainMs = postScanShieldUntil - SystemClock.elapsedRealtime()
                if (remainMs > 60L) {
                    mainHandler.removeCallbacks(releaseShieldRunnable)
                    mainHandler.postDelayed(releaseShieldRunnable, remainMs)
                    return
                }
            }
            mainHandler.removeCallbacks(releaseShieldRunnable)
            postScanShieldUntil = 0L

            // Do NOT intercept NFC tags when idle (matches v1.2.3): physical stickers only get
            // intercepted during explicit Read / Write / Lab sessions.
            disableReaderModeInternal()
            disableForegroundDispatchInternal()

            if (desiredKey == "hce") {
                try {
                    val component = ComponentName(activity, NdefHceService::class.java)
                    cardEmulation?.setPreferredService(activity, component)
                } catch (e: Exception) {
                    Log.w(TAG, "setPreferredService failed", e)
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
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
                resetDiscoveryTechSafe()
                try {
                    cardEmulation?.unsetPreferredService(activity)
                } catch (e: Exception) {
                    Log.w(TAG, "unsetPreferredService failed", e)
                }
                currentRoutingKey = "idle"
            }
        }
    }

    fun pushHardwareStatus() {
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

    private fun resetDiscoveryTechSafe() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            try {
                nfcAdapter?.resetDiscoveryTechnology(activity)
            } catch (e: Exception) {
                Log.w(TAG, "resetDiscoveryTechnology failed", e)
            }
        }
        listenOnlyActive = false
    }

    private fun enableForegroundDispatchInternal() {
        val adapter = nfcAdapter ?: return
        try {
            adapter.enableForegroundDispatch(activity, foregroundPendingIntent, null, null)
        } catch (e: Exception) {
            Log.w(TAG, "enableForegroundDispatch failed", e)
        }
    }

    private fun disableForegroundDispatchInternal() {
        try {
            nfcAdapter?.disableForegroundDispatch(activity)
        } catch (e: Exception) {
            Log.w(TAG, "disableForegroundDispatch failed", e)
        }
    }

    private fun disableReaderModeInternal() {
        try {
            nfcAdapter?.disableReaderMode(activity)
        } catch (e: Exception) {
            Log.w(TAG, "disableReaderMode failed", e)
        }
    }

    companion object {
        private const val TAG = "NfcSessionController"
        private const val MODE_IDLE = "idle"
        private const val MODE_READ = "read"
        private const val MODE_WRITE = "write"
        private const val READ_DEBOUNCE_MS = 1800L
        private const val WRITE_DEBOUNCE_MS = 2400L
        private const val POST_SCAN_SHIELD_MS = 1800L
    }
}
