package com.nfcvault.app

import android.content.Context
import android.app.KeyguardManager
import android.nfc.cardemulation.HostApduService
import android.os.Bundle
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject

/**
 * Emulates an NFC Forum Type 4 Tag (AID D2760000850101) carrying the active NDEF payload,
 * with live APDU hex sniffer ring buffer and optional custom APDU responder rules.
 */
class NdefHceService : HostApduService() {

    private data class CompiledApduRule(
        val prefix: String,
        val response: ByteArray,
        val label: String,
    )

    private data class CachedNdefPayload(
        val base64: String,
        val ndefSize: Int,
        val fileBytes: ByteArray?,
    )

    @Volatile
    private var selectedFile: Int = FILE_NONE
    @Volatile
    private var selectedT4tVersion: Int = T4T_VERSION_2_0
    @Volatile
    private var ndefReadStarted: Boolean = false
    private val store by lazy { VaultStore(applicationContext) }
    @Volatile
    private var cachedRulesSnapshot: Pair<String, List<CompiledApduRule>> = "" to emptyList()
    @Volatile
    private var cachedNdefSnapshot: CachedNdefPayload? = null

    private fun getCachedNdefPayload(store: VaultStore): CachedNdefPayload? {
        val b64 = store.getActiveHceNdefBase64()
        if (b64.isEmpty()) {
            if (cachedNdefSnapshot != null) cachedNdefSnapshot = null
            return null
        }
        val snap = cachedNdefSnapshot
        if (snap != null && snap.base64 == b64) return snap
        val decoded = store.getActiveHceNdefBytes()
        if (decoded == null || decoded.isEmpty()) {
            cachedNdefSnapshot = null
            return null
        }
        val fresh = CachedNdefPayload(b64, decoded.size, buildNdefFileOrNull(decoded))
        cachedNdefSnapshot = fresh
        return fresh
    }

    override fun processCommandApdu(commandApdu: ByteArray?, extras: Bundle?): ByteArray {
        val t0 = SystemClock.elapsedRealtime()
        if (commandApdu == null || commandApdu.size < 4) {
            return logAndReturn(commandApdu, SW_WRONG_PARAMS, t0, "")
        }
        if (store.isStopHceOnLockEnabled()) {
            val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
            if (km?.isDeviceLocked == true || km?.isKeyguardLocked == true) {
                if (store.getActiveHceCardId().isNotEmpty()) {
                    store.clearActiveHce()
                    HceKeepAliveService.stop(applicationContext)
                    HceKeepAliveService.notifyExternalHceStateChanged(applicationContext)
                }
                onApduStatus?.invoke("设备已锁屏，已按设置阻止 HCE 响应")
                return logAndReturn(commandApdu, SW_FILE_NOT_FOUND, t0, "LOCKED")
            }
        }
        val rxHex = NdefCodec.bytesToHex(commandApdu, "")

        // 0. Optional Custom APDU Responder Rules (for custom AID / non-standard reader debugging)
        if (store.isCustomApduEnabled()) {
            val matched = matchCustomRule(store, rxHex)
            if (matched != null) {
                val (respBytes, label) = matched
                onApduStatus?.invoke("自定义规则命中：$label")
                return logAndReturn(commandApdu, respBytes, t0, label)
            }
        }

        val ndefPayload = getCachedNdefPayload(store)
        if (ndefPayload == null) {
            onApduStatus?.invoke("收到读卡请求，但当前无激活 NDEF 数据")
            return logAndReturn(commandApdu, SW_FILE_NOT_FOUND, t0, "")
        }

        val cla = commandApdu[0].toInt() and 0xFF
        val ins = commandApdu[1].toInt() and 0xFF
        val p1 = commandApdu[2].toInt() and 0xFF
        val p2 = commandApdu[3].toInt() and 0xFF

        if (cla != 0x00) return logAndReturn(commandApdu, SW_CLA_NOT_SUPPORTED, t0, "")

        // 1. SELECT (0xA4)
        if (ins == 0xA4) {
            val lc = if (commandApdu.size >= 5) (commandApdu[4].toInt() and 0xFF) else 0
            if (commandApdu.size < 5 + lc) return logAndReturn(commandApdu, SW_WRONG_PARAMS, t0, "")
            val data = commandApdu.copyOfRange(5, 5 + lc)

            if (p1 == 0x04 && (data.contentEquals(NDEF_APP_AID) || data.contentEquals(NDEF_APP_AID_V1))) {
                val isV1 = data.contentEquals(NDEF_APP_AID_V1)
                selectedT4tVersion = if (isV1) T4T_VERSION_1_0 else T4T_VERSION_2_0
                selectedFile = FILE_NONE
                ndefReadStarted = false
                onApduStatus?.invoke(
                    if (isV1) "已握手 · 读卡器选中 NDEF 应用 (v1.0)"
                    else "已握手 · 读卡器选中 NDEF 应用 (v2.0)"
                )
                return logAndReturn(commandApdu, SW_OK, t0, if (isV1) "SELECT NDEF v1" else "SELECT NDEF v2")
            }

            if (p1 == 0x00 && lc == 2) {
                val fid = ((data[0].toInt() and 0xFF) shl 8) or (data[1].toInt() and 0xFF)
                return when (fid) {
                    0xE103 -> {
                        selectedFile = FILE_CC
                        ndefReadStarted = false
                        logAndReturn(commandApdu, SW_OK, t0, "SELECT CC")
                    }
                    0xE104 -> {
                        selectedFile = FILE_NDEF
                        ndefReadStarted = false
                        logAndReturn(commandApdu, SW_OK, t0, "SELECT NDEF FILE")
                    }
                    else -> {
                        selectedFile = FILE_NONE
                        ndefReadStarted = false
                        logAndReturn(commandApdu, SW_FILE_NOT_FOUND, t0, "")
                    }
                }
            }
            return logAndReturn(commandApdu, SW_FILE_NOT_FOUND, t0, "")
        }

        // 2. READ BINARY (0xB0)
        if (ins == 0xB0) {
            val offset = (p1 shl 8) or p2
            val le = parseLe(commandApdu)

            val fileBytes = when (selectedFile) {
                FILE_CC -> resolveCcFileForVersion(selectedT4tVersion)
                FILE_NDEF -> ndefPayload.fileBytes ?: return logAndReturn(commandApdu, SW_WRONG_PARAMS, t0, "")
                else -> return logAndReturn(commandApdu, SW_FILE_NOT_FOUND, t0, "")
            }

            if (offset < 0 || offset >= fileBytes.size) {
                return logAndReturn(commandApdu, SW_WRONG_PARAMS, t0, "")
            }

            val toRead = minOf(le, fileBytes.size - offset)
            val response = ByteArray(toRead + 2)
            System.arraycopy(fileBytes, offset, response, 0, toRead)
            response[toRead] = 0x90.toByte()
            response[toRead + 1] = 0x00.toByte()

            val tagName = if (selectedFile == FILE_CC) {
                if (selectedT4tVersion == T4T_VERSION_1_0) "READ CC v1" else "READ CC v2"
            } else "READ NDEF @${offset}"
            if (selectedFile == FILE_NDEF) {
                val (nextStarted, completed) = evaluateNdefReadCompletion(ndefReadStarted, offset, toRead, fileBytes.size)
                ndefReadStarted = nextStarted
                if (completed) {
                    onApduStatus?.invoke("已发送 NDEF (${ndefPayload.ndefSize} B)")
                    onTapCompleted?.invoke()
                }
            }
            return logAndReturn(commandApdu, response, t0, tagName)
        }

        if (ins == 0xD6) {
            return logAndReturn(commandApdu, SW_SECURITY_NOT_SATISFIED, t0, "")
        }

        return logAndReturn(commandApdu, SW_INS_NOT_SUPPORTED, t0, "")
    }

    private fun getCompiledRules(store: VaultStore): List<CompiledApduRule> {
        val raw = store.getCustomApduRulesJson()
        val snap = cachedRulesSnapshot
        if (raw == snap.first) return snap.second
        val parsed = mutableListOf<CompiledApduRule>()
        try {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                if (!obj.optBoolean("enabled", true)) continue
                val prefix = parseStrictHexBytesString(obj.optString("matchPrefix", "")) ?: continue
                val respHex = parseStrictHexBytesString(obj.optString("responseHex", "")) ?: continue
                val resp = HexUtils.hexToBytes(respHex)
                val label = obj.optString("label", "自定义规则").ifBlank { "自定义规则" }
                parsed.add(CompiledApduRule(prefix, resp, label))
            }
        } catch (_: Exception) {
            return emptyList()
        }
        val immutable = parsed.toList()
        cachedRulesSnapshot = raw to immutable
        return immutable
    }

    private fun matchCustomRule(store: VaultStore, rxHex: String): Pair<ByteArray, String>? {
        for (rule in getCompiledRules(store)) {
            if (rxHex.startsWith(rule.prefix)) {
                return rule.response to rule.label
            }
        }
        return null
    }

    private fun logAndReturn(rx: ByteArray?, tx: ByteArray, t0: Long, note: String): ByteArray {
        val dt = SystemClock.elapsedRealtime() - t0
        val sw = if (tx.size >= 2) {
            String.format("%02X%02X", tx[tx.size - 2].toInt() and 0xFF, tx[tx.size - 1].toInt() and 0xFF)
        } else ""
        val entry = JSONObject().apply {
            put("time", System.currentTimeMillis())
            put("rx", if (rx != null) NdefCodec.bytesToHex(rx, " ") else "")
            put("tx", NdefCodec.bytesToHex(tx, " "))
            put("sw", sw)
            put("ms", dt)
            put("note", note)
        }
        synchronized(apduLogLock) {
            if (apduLogs.size >= MAX_APDU_LOGS) apduLogs.removeFirst()
            apduLogs.addLast(entry)
        }
        onApduPacket?.invoke(entry.toString())
        return tx
    }

    private fun parseLe(apdu: ByteArray): Int {
        if (apdu.size < 5) return 256
        if (apdu.size >= 7 && apdu[4].toInt() == 0x00) {
            val ext = ((apdu[5].toInt() and 0xFF) shl 8) or (apdu[6].toInt() and 0xFF)
            return if (ext == 0) 65536 else ext
        }
        val shortLe = apdu[4].toInt() and 0xFF
        return if (shortLe == 0) 256 else shortLe
    }

    override fun onDeactivated(reason: Int) {
        selectedFile = FILE_NONE
        selectedT4tVersion = T4T_VERSION_2_0
        ndefReadStarted = false
    }

    companion object {
        private const val MAX_NDEF_FILE_SIZE = 0x7FFD

        internal fun parseStrictHexBytesString(raw: String): String? = HexUtils.parseStrictHex(raw)

        /**
         * Tracks whether a Type 4 NDEF read started from offset 0 before reaching the final byte,
         * preventing tail-only probes from falsely triggering tap completion or double-firing.
         */
        internal fun evaluateNdefReadCompletion(
            startedBefore: Boolean,
            offset: Int,
            toRead: Int,
            fileSize: Int,
        ): Pair<Boolean, Boolean> {
            val startedNow = startedBefore || (offset == 0 && toRead > 0)
            val completed = startedNow && toRead > 0 && offset + toRead >= fileSize
            return (if (completed) false else startedNow) to completed
        }

        internal fun buildNdefFileOrNull(ndefBytes: ByteArray): ByteArray? {
            if (ndefBytes.size > MAX_NDEF_FILE_SIZE) return null
            val len = ndefBytes.size
            val out = ByteArray(2 + len)
            out[0] = ((len shr 8) and 0xFF).toByte()
            out[1] = (len and 0xFF).toByte()
            System.arraycopy(ndefBytes, 0, out, 2, len)
            return out
        }

        private const val FILE_NONE = 0
        private const val FILE_CC = 1
        private const val FILE_NDEF = 2
        private const val MAX_APDU_LOGS = 120

        private val apduLogLock = Any()
        private val apduLogs = ArrayDeque<JSONObject>()

        fun getCapturedLogsJson(): String {
            synchronized(apduLogLock) {
                val arr = JSONArray()
                for (item in apduLogs) arr.put(item)
                return arr.toString()
            }
        }

        fun clearCapturedLogs() {
            synchronized(apduLogLock) { apduLogs.clear() }
        }

        @Volatile
        var onTapCompleted: (() -> Unit)? = null

        @Volatile
        var onApduStatus: ((String) -> Unit)? = null

        @Volatile
        var onApduPacket: ((String) -> Unit)? = null

        private val NDEF_APP_AID = byteArrayOf(
            0xD2.toByte(), 0x76, 0x00, 0x00, 0x85.toByte(), 0x01, 0x01
        )

        private val NDEF_APP_AID_V1 = byteArrayOf(
            0xD2.toByte(), 0x76, 0x00, 0x00, 0x85.toByte(), 0x01, 0x00
        )

        internal const val T4T_VERSION_1_0 = 0x10
        internal const val T4T_VERSION_2_0 = 0x20

        // Capability Container (15 bytes): Mapping v1.0 (0x10) for Android/OPPO fallback AID D2760000850100
        private val CC_FILE_V1 = byteArrayOf(
            0x00, 0x0F,
            0x10,
            0x00, 0x3B,
            0x00, 0x3B,
            0x04, 0x06,
            0xE1.toByte(), 0x04,
            0x7F, 0xFF.toByte(),
            0x00,
            0xFF.toByte()
        )

        // Capability Container (15 bytes): Mapping v2.0 (0x20), MLe=59B (0x003B) for max Android/iOS compatibility
        private val CC_FILE = byteArrayOf(
            0x00, 0x0F,
            0x20,
            0x00, 0x3B,
            0x00, 0x3B,
            0x04, 0x06,
            0xE1.toByte(), 0x04,
            0x7F, 0xFF.toByte(),
            0x00,
            0xFF.toByte()
        )

        internal fun resolveCcFileForVersion(t4tVersion: Int): ByteArray =
            if (t4tVersion == T4T_VERSION_1_0) CC_FILE_V1 else CC_FILE

        private val SW_OK = byteArrayOf(0x90.toByte(), 0x00)
        private val SW_FILE_NOT_FOUND = byteArrayOf(0x6A, 0x82.toByte())
        private val SW_WRONG_PARAMS = byteArrayOf(0x6B, 0x00)
        private val SW_SECURITY_NOT_SATISFIED = byteArrayOf(0x69, 0x82.toByte())
        private val SW_INS_NOT_SUPPORTED = byteArrayOf(0x6D, 0x00)
        private val SW_CLA_NOT_SUPPORTED = byteArrayOf(0x6E, 0x00)
    }
}
