package com.nfcvault.app

import android.util.Log
import android.nfc.FormatException
import android.nfc.NdefMessage
import android.nfc.NdefRecord
import android.nfc.Tag
import android.nfc.TagLostException
import android.nfc.tech.IsoDep
import android.nfc.tech.Ndef
import android.nfc.tech.NdefFormatable
import android.nfc.tech.NfcA
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.nio.charset.StandardCharsets

object NdefCodec {

    private const val TAG = "NdefCodec"

    fun bytesToHex(bytes: ByteArray, sep: String = ":"): String = HexUtils.bytesToHex(bytes, sep)

    fun parseHexUid(input: String): ByteArray? {
        val clean = NdefHceService.parseStrictHexBytesString(input) ?: return null
        if (clean.length !in setOf(8, 14, 20)) return null
        return HexUtils.hexToBytes(clean)
    }

    internal fun normalizeSafeUri(rawUri: String): String =
        UriSafetyPolicy.normalizeAllowedUri(rawUri, allowInternal = true)

    fun buildUriMessage(rawUri: String): ByteArray {
        val uri = normalizeSafeUri(rawUri)
        val record = NdefRecord.createUri(uri)
        return NdefMessage(arrayOf(record)).toByteArray()
    }

    fun buildTextMessage(text: String, lang: String = "zh"): ByteArray {
        val record = NdefRecord.createTextRecord(lang, text)
        return NdefMessage(arrayOf(record)).toByteArray()
    }

    fun buildEmptyMessage(): ByteArray {
        val emptyRecord = NdefRecord(NdefRecord.TNF_EMPTY, ByteArray(0), ByteArray(0), ByteArray(0))
        return NdefMessage(arrayOf(emptyRecord)).toByteArray()
    }

    fun buildWifiMessage(ssid: String, password: String): ByteArray {
        val ssidBytes = ssid.toByteArray(StandardCharsets.UTF_8)
        val passBytes = password.toByteArray(StandardCharsets.UTF_8)
        val isOpen = passBytes.isEmpty()

        val cred = ByteArrayOutputStream()
        fun writeTlv(type: Int, value: ByteArray) {
            cred.write((type shr 8) and 0xFF)
            cred.write(type and 0xFF)
            cred.write((value.size shr 8) and 0xFF)
            cred.write(value.size and 0xFF)
            cred.write(value)
        }

        writeTlv(0x1026, byteArrayOf(0x01))
        writeTlv(0x1045, ssidBytes)
        writeTlv(0x1003, if (isOpen) byteArrayOf(0x00, 0x01) else byteArrayOf(0x00, 0x20))
        writeTlv(0x100F, if (isOpen) byteArrayOf(0x00, 0x01) else byteArrayOf(0x00, 0x08))
        if (!isOpen) {
            writeTlv(0x1027, passBytes)
        }
        writeTlv(0x1020, byteArrayOf(-1, -1, -1, -1, -1, -1))

        val credBytes = cred.toByteArray()
        val wrapper = ByteArrayOutputStream()
        wrapper.write(0x10)
        wrapper.write(0x0E)
        wrapper.write((credBytes.size shr 8) and 0xFF)
        wrapper.write(credBytes.size and 0xFF)
        wrapper.write(credBytes)

        val record = NdefRecord.createMime("application/vnd.wfa.wsc", wrapper.toByteArray())
        return NdefMessage(arrayOf(record)).toByteArray()
    }
    private fun sanitizeVcardField(raw: String): String {
        return raw.replace("\r", "").replace("\n", "").replace("\u0000", "").trim()
    }

    internal fun escapeVcardText(raw: String): String {
        return sanitizeVcardField(raw)
            .replace("\\", "\\\\")
            .replace(";", "\\;")
            .replace(",", "\\,")
    }

    internal fun displayVcardText(value: String): String =
        Regex("""\\([\\,;])""").replace(value) { it.groupValues[1] }

    internal fun buildVcardText(name: String, phone: String, email: String, url: String): String {
        val sb = StringBuilder()
        sb.append("BEGIN:VCARD\r\n")
        sb.append("VERSION:3.0\r\n")
        val cleanName = escapeVcardText(name)
        if (cleanName.isNotEmpty()) {
            sb.append("FN:").append(cleanName).append("\r\n")
            sb.append("N:;").append(cleanName).append(";;;\r\n")
        }
        val cleanPhone = escapeVcardText(phone)
        if (cleanPhone.isNotEmpty()) {
            sb.append("TEL;TYPE=CELL:").append(cleanPhone).append("\r\n")
        }
        val cleanEmail = escapeVcardText(email)
        if (cleanEmail.isNotEmpty()) {
            sb.append("EMAIL:").append(cleanEmail).append("\r\n")
        }
        val cleanUrl = sanitizeVcardField(url)
        if (cleanUrl.isNotEmpty()) {
            val safeUrl = UriSafetyPolicy.normalizeAllowedUri(cleanUrl, allowInternal = false)
            sb.append("URL:").append(safeUrl).append("\r\n")
        }
        sb.append("END:VCARD")
        return sb.toString()
    }

    fun buildVcardMessage(name: String, phone: String, email: String, url: String): ByteArray {
        val vcard = buildVcardText(name, phone, email, url)
        val record = NdefRecord.createMime("text/vcard", vcard.toByteArray(StandardCharsets.UTF_8))
        return NdefMessage(arrayOf(record)).toByteArray()
    }


    internal fun normalizeBluetoothMac(raw: String): String? {
        val value = raw.trim()
        if (!Regex("""[0-9A-Fa-f]{2}(?:[ :-]?[0-9A-Fa-f]{2}){5}""").matches(value)) return null
        return value.replace(Regex("[ :-]"), "").uppercase()
    }

    fun buildBluetoothOobRecord(macInput: String, deviceName: String = ""): NdefRecord? {
        val cleanMac = normalizeBluetoothMac(macInput) ?: return null
        val macBytes = HexUtils.hexToBytes(cleanMac)
        // Bluetooth OOB requires MAC in Little-Endian order
        val macLe = macBytes.reversedArray()
        val nameBytes = deviceName.trim().toByteArray(Charsets.UTF_8)
        if (nameBytes.size > 60) {
            throw IllegalArgumentException("蓝牙设备名称超过 60 字节上限（当前 ${nameBytes.size} 字节），请缩短名称")
        }
        val eirSize = if (nameBytes.isNotEmpty()) 2 + nameBytes.size else 0
        val totalLen = 2 + 6 + eirSize
        val payload = ByteArray(totalLen)
        payload[0] = (totalLen and 0xFF).toByte()
        payload[1] = ((totalLen shr 8) and 0xFF).toByte()
        System.arraycopy(macLe, 0, payload, 2, 6)
        if (eirSize > 0) {
            payload[8] = (1 + nameBytes.size).toByte()
            payload[9] = 0x09 // Complete Local Name EIR type
            System.arraycopy(nameBytes, 0, payload, 10, nameBytes.size)
        }
        return NdefRecord.createMime("application/vnd.bluetooth.ep.oob", payload)
    }

    // Preserve content bytes. Trim identifiers only.
    internal fun compositeValues(type: String, item: JSONObject): Pair<String, String> {
        val first = item.optString("value1", "")
        val second = item.optString("value2", "")
        return (if (type == "text" || type == "wifi") first else first.trim()) to
            (if (type in setOf("wifi", "mime", "sms", "mailto")) second else second.trim())
    }

    fun buildMultiRecordMessage(recordsJson: String, aarPackage: String = ""): ByteArray {
        val arr = try { JSONArray(recordsJson) } catch (_: Exception) { return ByteArray(0) }
        val cleanAar = aarPackage.trim()
        if (cleanAar.isNotEmpty() && !AutomationEngine.PACKAGE_NAME_REGEX.matches(cleanAar)) {
            return ByteArray(0)
        }
        val records = mutableListOf<NdefRecord>()
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: return ByteArray(0)
            val before = records.size
            val type = item.optString("type", "").lowercase()
            val (v1, v2) = compositeValues(type, item)
            if (type == "wifi" && v1.isBlank()) return ByteArray(0)
            val v3 = item.optString("value3", "").trim()
            val v4 = item.optString("value4", "").trim()
            when (type) {
                "url" -> if (v1.isNotEmpty()) {
                    records.add(NdefRecord.createUri(normalizeSafeUri(v1)))
                }
                "tel" -> if (v1.isNotEmpty()) {
                    val rawNum = if (v1.startsWith("tel:", ignoreCase = true)) v1.substring(4) else v1
                    val safeTel = rawNum.replace("#", "%23")
                    records.add(NdefRecord.createUri("tel:$safeTel"))
                }
                "sms" -> if (v1.isNotEmpty()) {
                    val rawNum = if (v1.startsWith("sms:", ignoreCase = true)) v1.substring(4) else v1
                    val safeSms = rawNum.replace("#", "%23")
                    val smsUri = if (v2.isNotEmpty()) "sms:$safeSms?body=${android.net.Uri.encode(v2)}" else "sms:$safeSms"
                    records.add(NdefRecord.createUri(smsUri))
                }
                "mailto" -> if (v1.isNotEmpty()) {
                    val mailUri = if (v2.isNotEmpty()) "mailto:$v1?subject=${android.net.Uri.encode(v2)}" else "mailto:$v1"
                    records.add(NdefRecord.createUri(mailUri))
                }
                "geo" -> if (v1.isNotEmpty()) records.add(NdefRecord.createUri(if (v1.startsWith("geo:")) v1 else "geo:$v1"))
                "text" -> if (v1.isNotEmpty()) records.add(NdefRecord.createTextRecord("zh", v1))
                "wifi" -> if (v1.isNotEmpty()) {
                    val msgBytes = buildWifiMessage(v1, v2)
                    if (msgBytes.isNotEmpty()) records.addAll(NdefMessage(msgBytes).records)
                }
                "vcard" -> {
                    val msgBytes = buildVcardMessage(v1, v2, v3, v4)
                    if (msgBytes.isNotEmpty()) records.addAll(NdefMessage(msgBytes).records)
                }
                "bluetooth" -> {
                    records.add(buildBluetoothOobRecord(v1, v2) ?: return ByteArray(0))
                }
                "mime" -> if (v1.isNotEmpty() && v2.isNotEmpty()) {
                    val cleanMime = v1.lowercase()
                    if (Regex("""^[a-z0-9.+_-]+/[a-z0-9.+_-]+$""").matches(cleanMime)) {
                        records.add(NdefRecord.createMime(cleanMime, v2.toByteArray(Charsets.UTF_8)))
                    }
                }
                "external" -> if (v1.isNotEmpty() && v2.isNotEmpty()) {
                    records.add(NdefRecord.createExternal(v1, v2, v3.toByteArray(Charsets.UTF_8)))
                }
            }
            // Never silently drop an unencodable row from a composite message.
            if (records.size == before) return ByteArray(0)
        }
        if (cleanAar.isNotEmpty()) {
            records.add(NdefRecord.createApplicationRecord(cleanAar))
        }
        if (records.isEmpty()) return ByteArray(0)
        return NdefMessage(records.toTypedArray()).toByteArray()
    }

    fun validateTargetTagSnapshot(
        liveUid: String,
        liveMaxSize: Int,
        liveWritable: Boolean?,
        expectedTag: JSONObject?
    ): String? {
        if (expectedTag == null || expectedTag.length() == 0) return null
        val normUid = { v: String -> v.replace(Regex("""[:\s-]"""), "").uppercase() }
        val expUid = expectedTag.optString("uid", "").trim()
        if (expUid.isNotEmpty() && normUid(expUid) != normUid(liveUid)) {
            return "目标贴纸 UID 不一致（预期 $expUid，当前 ${liveUid.ifEmpty { "未知" }}），已中止写入以防误覆盖"
        }
        val expMaxSize = expectedTag.optInt("maxSize", 0)
        if (expMaxSize > 0 && liveMaxSize > 0 && expMaxSize != liveMaxSize) {
            return "目标贴纸容量与会话快照不一致（预期 ${expMaxSize} B，当前 ${liveMaxSize} B），已中止写入以防误覆盖"
        }
        if (expectedTag.has("writable") && !expectedTag.isNull("writable") && liveWritable != null) {
            val expWritable = expectedTag.optBoolean("writable")
            if (expWritable != liveWritable) {
                val expTxt = if (expWritable) "可写" else "只读"
                val curTxt = if (liveWritable) "可写" else "只读"
                return "目标贴纸只读状态与会话快照不一致（预期${expTxt}，当前${curTxt}），已中止写入以防误覆盖"
            }
        }
        return null
    }

    fun writeNdefToTag(
        tag: Tag,
        ndefBytes: ByteArray,
        operation: String,
        expectedTag: JSONObject? = null
    ): JSONObject {
        val uidHex = bytesToHex(tag.id ?: ByteArray(0), ":")
        val message = try {
            NdefMessage(ndefBytes)
        } catch (_: Exception) {
            return writeResult(false, uidHex, 0, 0, false, "待写入的 NDEF 数据格式无效")
        }

        val payloadLen = message.toByteArray().size

        // 1. Standard formatted NDEF tag (NTAG213/215/216, Ultralight, Type 4, etc.)
        val ndef = Ndef.get(tag)
        val preflightErr = validateTargetTagSnapshot(
            uidHex,
            ndef?.maxSize ?: 0,
            ndef?.isWritable,
            expectedTag
        )
        if (preflightErr != null) {
            return writeResult(false, uidHex, 0, ndef?.maxSize ?: 0, false, preflightErr)
                .put("aborted", true)
                .put("written", false)
        }
        if (operation == "format" && ndef != null)
            return writeResult(false, uidHex, 0, 0, false, "已支持 NDEF，无需格式化。原内容未更改。")
        if (operation == "lock" && ndef == null)
            return writeResult(false, uidHex, 0, 0, false, "未检测到 NDEF 标签，无法锁定为只读")
        if (operation == "wipe" && ndef == null)
            return writeResult(false, uidHex, 0, 0, false, "未检测到 NDEF，无法清空。请先确认标签类型。")
        if (ndef != null) {
            return try {
                ndef.connect()
                val connectedErr = validateTargetTagSnapshot(uidHex, ndef.maxSize, ndef.isWritable, expectedTag)
                if (connectedErr != null) {
                    return writeResult(false, uidHex, 0, ndef.maxSize, false, connectedErr)
                        .put("aborted", true)
                        .put("written", false)
                }
                if (operation == "lock") {
                    if (!ndef.isWritable) {
                        writeResult(false, uidHex, 0, ndef.maxSize, false, "该贴纸已经是只读状态")
                    } else if (!ndef.canMakeReadOnly()) {
                        writeResult(false, uidHex, 0, ndef.maxSize, false, "该芯片不支持硬件永久只读锁定")
                    } else {
                        val locked = ndef.makeReadOnly()
                        writeResult(
                            locked,
                            uidHex,
                            0,
                            ndef.maxSize,
                            false,
                            if (locked) "已永久锁定为只读，后续将无法改写" else "只读锁定失败，请保持贴紧重试"
                        )
                    }
                } else if (!ndef.isWritable) {
                    writeResult(false, uidHex, 0, ndef.maxSize, false, "该贴纸已锁定为只读，无法覆盖写入")
                } else if (ndef.maxSize in 1 until payloadLen) {
                    writeResult(
                        false,
                        uidHex,
                        0,
                        ndef.maxSize,
                        false,
                        "贴纸容量不足（需 $payloadLen B，贴纸上限 ${ndef.maxSize} B）"
                    )
                } else {
                    ndef.writeNdefMessage(message)
                    val capInfo = if (ndef.maxSize > 0) "$payloadLen / ${ndef.maxSize} B" else "$payloadLen B"
                    val readback = try { ndef.ndefMessage } catch (_: Exception) { null }
                    val same = readback != null && readback.toByteArray().contentEquals(message.toByteArray())
                    val status = when {
                        readback == null -> "已写入，未能回读。请在读取页核对"
                        !same -> "回读内容不一致，请重新读取核对"
                        operation == "wipe" -> "已清空并回读验证"
                        else -> "写入并验证成功（$capInfo）"
                    }
                    writeResult(same,uidHex,payloadLen,ndef.maxSize,false,status)
                        .put("verified",same).put("written",true)
                }
            } catch (_: TagLostException) {
                writeResult(false, uidHex, 0, 0, false, "写入中断：贴纸移开过快，请贴紧保持 1 秒再试")
            } catch (_: FormatException) {
                writeResult(false, uidHex, 0, 0, false, "贴纸拒绝了该 NDEF 格式")
            } catch (e: IOException) {
                writeResult(false, uidHex, 0, 0, false, "写入失败：${e.message ?: "I/O 通信中断，请重新贴近"}")
            } catch (e: Exception) {
                writeResult(false, uidHex, 0, 0, false, "写入异常：${e.message ?: "未知错误"}")
            } finally {
                try { ndef.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
            }
        }

        // 2. Brand-new unformatted blank tag
        val formatable = NdefFormatable.get(tag)
        if (formatable != null && operation != "format")
            return writeResult(false, uidHex, 0, 0, false, "未检测到 NDEF。请确认是空白贴纸，再单独选择格式化。")
        if (formatable != null) {
            return try {
                formatable.connect()
                formatable.format(message)
                writeResult(true, uidHex, payloadLen, 0, true, "已完成 NDEF 格式化，可写入内容")
            } catch (_: TagLostException) {
                writeResult(false, uidHex, 0, 0, false, "格式化中断：贴纸移开过快，请贴紧保持 1 秒再试")
            } catch (e: IOException) {
                writeResult(false, uidHex, 0, 0, false, "格式化失败。请确认是可写空白贴纸。门禁卡或受保护卡可能不支持此操作。")
            } catch (e: Exception) {
                writeResult(false, uidHex, 0, 0, false, "格式化异常：${e.message ?: "未知错误"}")
            } finally {
                try { formatable.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
            }
        }

        return writeResult(
            false,
            uidHex,
            0,
            0,
            false,
            "该卡片不支持 NDEF 写入（请使用 NTAG213/215/216 等可写 NFC 贴纸）"
        )
    }

    private fun writeResult(
        ok: Boolean,
        uid: String,
        bytesWritten: Int,
        maxSize: Int,
        formatted: Boolean,
        message: String
    ): JSONObject = JSONObject().apply {
        put("ok", ok)
        put("uid", uid)
        put("bytesWritten", bytesWritten)
        put("maxSize", maxSize)
        put("formatted", formatted)
        put("message", message)
    }

    private data class RfTagMeta(val sakHex: String, val atqaHex: String, val atsHex: String)

    private data class NdefReadSnapshot(
        val rawNdefBytes: ByteArray?,
        val ndefKind: String,
        val summary: String,
        val payloadText: String,
        val ndefType: String,
        val maxSize: Int,
        val writable: Boolean,
        val canMakeReadOnly: Boolean,
        val recordCount: Int,
        val ndefReadStatus: String,
    )

    private fun readRfMetadata(tag: Tag): RfTagMeta {
        var sakHex = ""
        var atqaHex = ""
        var atsHex = ""
        try {
            val nfcA = NfcA.get(tag)
            if (nfcA != null) {
                sakHex = String.format("%02X", nfcA.sak.toInt() and 0xFF)
                atqaHex = bytesToHex(nfcA.atqa, "")
            }
        } catch (e: Exception) {
            Log.w(TAG, "Read NfcA SAK/ATQA failed", e)
        }
        try {
            val iso = IsoDep.get(tag)
            val hist = iso?.historicalBytes ?: iso?.hiLayerResponse
            if (hist != null && hist.isNotEmpty()) {
                atsHex = bytesToHex(hist, "")
            }
        } catch (e: Exception) {
            Log.w(TAG, "Read IsoDep ATS failed", e)
        }
        return RfTagMeta(sakHex, atqaHex, atsHex)
    }

    private fun readNdefSnapshot(tag: Tag): NdefReadSnapshot {
        var rawNdefBytes: ByteArray? = null
        var ndefKind = "uid"
        var summary = ""
        var payloadText = ""
        var ndefType = ""
        var maxSize = 0
        var writable = false
        var canMakeReadOnly = false
        var recordCount = 0
        var ndefReadStatus = "none"

        try {
            val ndef = Ndef.get(tag)
            if (ndef != null) {
                maxSize = ndef.maxSize
                writable = ndef.isWritable
                ndefType = ndef.type ?: ""
                canMakeReadOnly = try { ndef.canMakeReadOnly() } catch (_: Exception) { false }
                var msg: NdefMessage? = null
                var readFailed = false
                try {
                    ndef.connect()
                    msg = ndef.ndefMessage ?: ndef.cachedNdefMessage
                } catch (_: Exception) {
                    readFailed = true
                    msg = ndef.cachedNdefMessage
                } finally {
                    try { ndef.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
                }
                if (msg != null && msg.records.isNotEmpty()) {
                    val isEmptyRecord = msg.records.size == 1 && msg.records[0].tnf == NdefRecord.TNF_EMPTY
                    if (!isEmptyRecord) {
                        rawNdefBytes = msg.toByteArray()
                        recordCount = msg.records.size
                        val parsed = summarizeNdef(msg)
                        ndefKind = parsed.first
                        summary = parsed.second
                        payloadText = parsed.third
                        ndefReadStatus = "ok"
                    } else {
                        ndefReadStatus = "empty"
                    }
                } else {
                    ndefReadStatus = if (readFailed) "error" else "empty"
                }
            } else {
                val form = NdefFormatable.get(tag)
                if (form != null) {
                    writable = true
                    ndefReadStatus = "unformatted"
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Inspect NDEF tag failed", e)
            ndefReadStatus = "error"
        }
        return NdefReadSnapshot(
            rawNdefBytes, ndefKind, summary, payloadText, ndefType,
            maxSize, writable, canMakeReadOnly, recordCount, ndefReadStatus,
        )
    }

    fun inspectTag(tag: Tag): JSONObject {
        val uidBytes = tag.id ?: ByteArray(0)
        val uidHex = bytesToHex(uidBytes, ":")
        val techs = tag.techList.map { it.substringAfterLast('.') }
        val rf = readRfMetadata(tag)
        val snap = readNdefSnapshot(tag)

        val hasNdef = snap.rawNdefBytes != null && snap.rawNdefBytes.isNotEmpty()
        var transitInfo: JSONObject? = null
        if (!hasNdef && "IsoDep" in techs) {
            transitInfo = try {
                TransitCardReader.tryReadQuick(tag)
            } catch (e: Exception) {
                Log.w(TAG, "Quick transit probe failed", e)
                null
            }
        }
        val isType2NfcA = rf.sakHex.equals("00", ignoreCase = true) && "NfcA" in techs
        val preChipModel = if (isType2NfcA) "" else detectChipModel(tag, rf.sakHex, snap.maxSize, techs)
        val health = try {
            TagDiagnosticsEngine.inspectHealth(
                tag = tag,
                ndefSize = snap.rawNdefBytes?.size ?: 0,
                maxSize = snap.maxSize,
                writable = snap.writable,
                sakHex = rf.sakHex,
                techs = techs,
                chipModel = preChipModel,
                ntagCounter = -1,
            )
        } catch (_: Exception) {
            null
        }
        val chipModel = preChipModel.ifBlank {
            health?.optString("chipFamily", "")?.takeIf { it.isNotBlank() }
                ?: detectChipModel(tag, rf.sakHex, snap.maxSize, techs)
        }
        val ntagCounter = health?.optInt("counter", -1) ?: -1

        return JSONObject().apply {
            if (health != null) put("health", health)
            put("uid", uidHex)
            put("chipModel", chipModel)
            put("ndefType", snap.ndefType)
            put("canMakeReadOnly", snap.canMakeReadOnly)
            put("recordCount", snap.recordCount)
            put("uidLength", uidBytes.size)
            put("sak", rf.sakHex)
            put("atqa", rf.atqaHex)
            put("ats", rf.atsHex)
            put("nfcCounter", ntagCounter)
            put("isM1", "MifareClassic" in techs || rf.sakHex == "08" || rf.sakHex == "18")
            put("isNtag", rf.sakHex == "00" && "NfcA" in techs)
            if (transitInfo != null) put("transitInfo", transitInfo)
            put("techs", techs.joinToString(" · "))
            put("hasNdef", hasNdef)
            put("ndefReadStatus", snap.ndefReadStatus)
            put("ndefSize", snap.rawNdefBytes?.size ?: 0)
            put("maxSize", snap.maxSize)
            put("writable", snap.writable)
            put("ndefBase64", if (snap.rawNdefBytes != null) Base64.encodeToString(snap.rawNdefBytes, Base64.NO_WRAP) else "")
            put("kind", snap.ndefKind)
            put("summary", snap.summary.ifEmpty { if (uidHex.isNotEmpty()) "UID $uidHex" else "未知贴纸" })
            put("payloadText", snap.payloadText)
            if (snap.ndefKind == "wifi" && snap.rawNdefBytes != null) {
                val wifiPass = try {
                    extractWifiPassword(NdefMessage(snap.rawNdefBytes))
                } catch (_: Exception) {
                    ""
                }
                if (wifiPass.isNotEmpty()) put("wifiPass", wifiPass)
            }
        }
    }

    fun summarizeNdef(message: NdefMessage): Triple<String, String, String> {
        val rec = message.records.firstOrNull() ?: return Triple("uid", "", "")
        return when (rec.tnf) {
            NdefRecord.TNF_WELL_KNOWN -> {
                if (rec.type.contentEquals(NdefRecord.RTD_URI)) {
                    val uri = rec.toUri()?.toString() ?: ""
                    Triple("url", uri, uri)
                } else if (rec.type.contentEquals(NdefRecord.RTD_TEXT)) {
                    val payload = rec.payload
                    val text = if (payload.isNotEmpty()) {
                        val isUtf16 = (payload[0].toInt() and 0x80) != 0
                        val langLen = payload[0].toInt() and 0x3F
                        if (1 + langLen <= payload.size) {
                            String(
                                payload,
                                1 + langLen,
                                payload.size - 1 - langLen,
                                if (isUtf16) StandardCharsets.UTF_16 else StandardCharsets.UTF_8
                            )
                        } else ""
                    } else ""
                    Triple("text", text, text)
                } else {
                    Triple("raw", "NDEF 记录 (${message.toByteArray().size} B)", "")
                }
            }
            NdefRecord.TNF_MIME_MEDIA -> {
                val mime = String(rec.type, StandardCharsets.US_ASCII)
                if (mime.equals("application/vnd.wfa.wsc", ignoreCase = true)) {
                    val ssid = extractWifiSsid(rec.payload)
                    Triple("wifi", if (ssid.isNotEmpty()) "Wi-Fi · $ssid" else "Wi-Fi 配置贴纸", ssid)
                } else if (mime.equals("text/vcard", ignoreCase = true) || mime.equals("text/x-vcard", ignoreCase = true)) {
                    val raw = String(rec.payload, StandardCharsets.UTF_8)
                    val fnRegex = Regex("""^FN(?:;[^:]*)?:(.+)$""", RegexOption.IGNORE_CASE)
                    val fnLine = raw.lineSequence()
                        .mapNotNull { line -> fnRegex.matchEntire(line.trim())?.groupValues?.get(1)?.trim() }
                        .firstOrNull { it.isNotEmpty() }
                        .orEmpty()
                    Triple("vcard", if (fnLine.isNotEmpty()) "电子名片 · ${displayVcardText(fnLine)}" else "电子名片 (vCard)", raw)
                } else {
                    Triple("raw", "MIME · $mime", mime)
                }
            }
            NdefRecord.TNF_ABSOLUTE_URI -> {
                val uri = String(rec.type, StandardCharsets.UTF_8)
                Triple("url", uri, uri)
            }
            NdefRecord.TNF_EXTERNAL_TYPE -> {
                val ext = String(rec.type, StandardCharsets.UTF_8)
                if (ext.equals("android.com:pkg", ignoreCase = true)) {
                    val pkg = String(rec.payload, StandardCharsets.UTF_8).trim()
                    Triple("url", if (pkg.isNotEmpty()) "启动应用 · $pkg" else "启动应用", "")
                } else {
                    Triple("raw", "外部记录 · $ext", ext)
                }
            }
            else -> Triple("raw", "原始 NDEF (${message.toByteArray().size} B)", "")
        }
    }

    private fun extractWifiSsid(data: ByteArray): String = extractWifiCredentials(data).first

    internal const val WSC_MAX_INPUT_BYTES = 4096
    internal const val WSC_MAX_RECURSION_DEPTH = 6
    internal const val WSC_MAX_TLV_COUNT = 128

    internal data class WscParseResult(
        val ok: Boolean,
        val ssid: String = "",
        val pass: String = "",
        val error: String = "",
    )

    internal fun parseWifiCredentialsBounded(data: ByteArray): WscParseResult {
        if (data.size > WSC_MAX_INPUT_BYTES) {
            return WscParseResult(false, error = "WSC 数据超过 ${WSC_MAX_INPUT_BYTES}B 上限")
        }
        val budget = intArrayOf(0, 0) // [0]=tlvCount, [1]=inspectedBytes
        return parseWscRange(data, 0, data.size, 0, budget)
    }

    private fun parseWscRange(
        data: ByteArray,
        start: Int,
        end: Int,
        depth: Int,
        budget: IntArray,
    ): WscParseResult {
        if (depth > WSC_MAX_RECURSION_DEPTH) {
            return WscParseResult(false, error = "WSC Credential 嵌套深度超过 $WSC_MAX_RECURSION_DEPTH 层上限")
        }
        var ssid = ""
        var pass = ""
        var i = start
        while (i < end) {
            val remaining = end - i
            val isTrailingPadding = (i until end).all { idx ->
                val b = data[idx].toInt() and 0xFF
                b == 0x00 || b == 0xFF
            }
            if (isTrailingPadding && (ssid.isNotEmpty() || pass.isNotEmpty())) {
                break
            }
            if (remaining < 4) {
                return WscParseResult(false, error = "WSC TLV 头部截断")
            }
            budget[0] += 1
            if (budget[0] > WSC_MAX_TLV_COUNT) {
                return WscParseResult(false, error = "WSC TLV 数量超过 $WSC_MAX_TLV_COUNT 上限")
            }
            val type = ((data[i].toInt() and 0xFF) shl 8) or (data[i + 1].toInt() and 0xFF)
            val len = ((data[i + 2].toInt() and 0xFF) shl 8) or (data[i + 3].toInt() and 0xFF)
            i += 4
            if (len < 0 || i + len > end) {
                return WscParseResult(false, error = "WSC TLV 长度越界或截断")
            }
            budget[1] += 4 + len
            if (budget[1] > WSC_MAX_INPUT_BYTES * 2) {
                return WscParseResult(false, error = "WSC 解析字节预算超限")
            }
            when (type) {
                0x100E -> {
                    val nested = parseWscRange(data, i, i + len, depth + 1, budget)
                    if (!nested.ok) return nested
                    if (nested.ssid.isNotEmpty()) ssid = nested.ssid
                    if (nested.pass.isNotEmpty()) pass = nested.pass
                }
                0x1045 -> ssid = String(data, i, len, StandardCharsets.UTF_8)
                0x1027 -> pass = String(data, i, len, StandardCharsets.UTF_8)
            }
            i += len
        }
        return WscParseResult(true, ssid, pass)
    }

    fun extractWifiPassword(message: NdefMessage): String {
        val wscRec = message.records.firstOrNull { rec ->
            rec.tnf == NdefRecord.TNF_MIME_MEDIA &&
                String(rec.type, StandardCharsets.UTF_8).equals("application/vnd.wfa.wsc", ignoreCase = true)
        } ?: return ""
        return extractWifiCredentials(wscRec.payload).second
    }

    fun extractWifiCredentials(data: ByteArray): Pair<String, String> {
        val res = parseWifiCredentialsBounded(data)
        return if (res.ok) res.ssid to res.pass else "" to ""
    }

    private fun detectChipModel(tag: Tag, sakHex: String, maxSize: Int, techs: List<String>): String {
        // Only send NXP GET_VERSION (0x60) on Type 2 tags (SAK 00: NTAG21x / Ultralight EV1);
        // sending 0x60 to ISO-DEP (SAK 20) or MIFARE Classic (SAK 08/18, where 0x60 = AUTH_KEY_A) disrupts RF state.
        if (sakHex.equals("00", ignoreCase = true)) {
        try {
            val nfcA = NfcA.get(tag)
            if (nfcA != null) {
                nfcA.connect()
                try {
                    val resp = nfcA.transceive(byteArrayOf(0x60.toByte()))
                    if (resp != null && resp.size >= 7 && (resp[1].toInt() and 0xFF) == 0x04) {
                        val prodType = resp[2].toInt() and 0xFF
                        val storage = resp[6].toInt() and 0xFF
                        if (prodType == 0x04) {
                            return when (storage) {
                                0x0F -> "NXP NTAG213"
                                0x11 -> "NXP NTAG215"
                                0x13 -> "NXP NTAG216"
                                else -> "NXP NTAG21x"
                            }
                        } else if (prodType == 0x03) {
                            return when (storage) {
                                0x0B -> "MIFARE Ultralight EV1 (48B)"
                                0x0E -> "MIFARE Ultralight EV1 (128B)"
                                else -> "MIFARE Ultralight EV1"
                            }
                        }
                    }
                } finally {
                    try { nfcA.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "NTAG GET_VERSION chip model probe failed", e)
        }
        }

        // Heuristic fallback by SAK / maxSize / tech
        return when {
            sakHex == "00" && maxSize in 120..160 -> "NTAG213 (兼容)"
            sakHex == "00" && maxSize in 480..540 -> "NTAG215 (兼容)"
            sakHex == "00" && maxSize in 850..920 -> "NTAG216 (兼容)"
            sakHex == "00" && maxSize in 40..64 -> "MIFARE Ultralight"
            sakHex == "08" -> "MIFARE Classic 1K"
            sakHex == "18" -> "MIFARE Classic 4K"
            sakHex == "20" && "IsoDep" in techs -> "ISO-DEP / CPU 智能卡"
            "NfcV" in techs -> "ISO 15693 (NFC-V)"
            "NfcF" in techs -> "FeliCa (NFC-F)"
            "NfcB" in techs -> "ISO 14443-B (NFC-B)"
            else -> "通用 NFC 标签"
        }
    }
}
