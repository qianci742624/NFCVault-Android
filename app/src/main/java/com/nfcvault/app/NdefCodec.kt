package com.nfcvault.app

import android.nfc.FormatException
import android.nfc.NdefMessage
import android.nfc.NdefRecord
import android.nfc.Tag
import android.nfc.TagLostException
import android.nfc.tech.Ndef
import android.nfc.tech.NdefFormatable
import android.nfc.tech.NfcA
import android.util.Base64
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.nio.charset.StandardCharsets

object NdefCodec {

    fun bytesToHex(bytes: ByteArray, sep: String = ":"): String {
        if (bytes.isEmpty()) return ""
        val sb = StringBuilder(bytes.size * (2 + sep.length))
        for (i in bytes.indices) {
            if (i > 0 && sep.isNotEmpty()) sb.append(sep)
            sb.append(String.format("%02X", bytes[i]))
        }
        return sb.toString()
    }

    fun parseHexUid(input: String): ByteArray? {
        val clean = input.replace(Regex("[^0-9a-fA-F]"), "")
        if (clean.length !in setOf(8, 14, 20)) return null
        val out = ByteArray(clean.length / 2)
        for (i in out.indices) {
            out[i] = clean.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
        return out
    }

    fun buildUriMessage(rawUri: String): ByteArray {
        val trimmed = rawUri.trim()
        val uri = if (trimmed.contains("://") || trimmed.startsWith("tel:") || trimmed.startsWith("mailto:")) {
            trimmed
        } else {
            "https://$trimmed"
        }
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

    /**
     * Writes an NDEF message onto a physical NFC sticker.
     * Supports both already-formatted Ndef tags and brand-new blank NdefFormatable tags.
     */
    fun writeNdefToTag(tag: Tag, ndefBytes: ByteArray): JSONObject {
        val uidHex = bytesToHex(tag.id ?: ByteArray(0), ":")
        val message = try {
            NdefMessage(ndefBytes)
        } catch (_: Exception) {
            return writeResult(false, uidHex, 0, 0, false, "待写入的 NDEF 数据格式无效")
        }

        val payloadLen = message.toByteArray().size

        // 1. Standard formatted NDEF tag (NTAG213/215/216, Ultralight, Type 4, etc.)
        val ndef = Ndef.get(tag)
        if (ndef != null) {
            return try {
                ndef.connect()
                if (!ndef.isWritable) {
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
                    writeResult(true, uidHex, payloadLen, ndef.maxSize, false, "写入成功（$capInfo）")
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
                try { ndef.close() } catch (_: Exception) {}
            }
        }

        // 2. Brand-new unformatted blank tag
        val formatable = NdefFormatable.get(tag)
        if (formatable != null) {
            return try {
                formatable.connect()
                formatable.format(message)
                writeResult(true, uidHex, payloadLen, 0, true, "已格式化空白贴纸并写入（$payloadLen B）")
            } catch (_: TagLostException) {
                writeResult(false, uidHex, 0, 0, false, "格式化中断：贴纸移开过快，请贴紧保持 1 秒再试")
            } catch (e: IOException) {
                writeResult(false, uidHex, 0, 0, false, "格式化写入失败：${e.message ?: "请重新贴近空白贴纸"}")
            } catch (e: Exception) {
                writeResult(false, uidHex, 0, 0, false, "格式化异常：${e.message ?: "未知错误"}")
            } finally {
                try { formatable.close() } catch (_: Exception) {}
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

    fun inspectTag(tag: Tag): JSONObject {
        val uidBytes = tag.id ?: ByteArray(0)
        val uidHex = bytesToHex(uidBytes, ":")
        val techs = tag.techList.map { it.substringAfterLast('.') }

        var sakHex = ""
        var atqaHex = ""
        try {
            val nfcA = NfcA.get(tag)
            if (nfcA != null) {
                sakHex = String.format("%02X", nfcA.sak.toInt() and 0xFF)
                atqaHex = bytesToHex(nfcA.atqa, "")
            }
        } catch (_: Exception) {
        }

        var rawNdefBytes: ByteArray? = null
        var ndefKind = "uid"
        var summary = ""
        var payloadText = ""
        var maxSize = 0
        var writable = false

        try {
            val ndef = Ndef.get(tag)
            if (ndef != null) {
                maxSize = ndef.maxSize
                writable = ndef.isWritable
                var msg = ndef.cachedNdefMessage
                if (msg == null) {
                    try {
                        ndef.connect()
                        msg = ndef.ndefMessage
                    } catch (_: Exception) {
                    } finally {
                        try { ndef.close() } catch (_: Exception) {}
                    }
                }
                if (msg != null && msg.records.isNotEmpty()) {
                    val isEmptyRecord = msg.records.size == 1 && msg.records[0].tnf == NdefRecord.TNF_EMPTY
                    if (!isEmptyRecord) {
                        rawNdefBytes = msg.toByteArray()
                        val parsed = summarizeNdef(msg)
                        ndefKind = parsed.first
                        summary = parsed.second
                        payloadText = parsed.third
                    }
                }
            }
        } catch (_: Exception) {
        }

        return JSONObject().apply {
            put("uid", uidHex)
            put("uidLength", uidBytes.size)
            put("sak", sakHex)
            put("atqa", atqaHex)
            put("techs", techs.joinToString(" · "))
            put("hasNdef", rawNdefBytes != null && rawNdefBytes.isNotEmpty())
            put("ndefSize", rawNdefBytes?.size ?: 0)
            put("maxSize", maxSize)
            put("writable", writable)
            put("ndefBase64", if (rawNdefBytes != null) Base64.encodeToString(rawNdefBytes, Base64.NO_WRAP) else "")
            put("kind", ndefKind)
            put("summary", summary.ifEmpty { if (uidHex.isNotEmpty()) "UID $uidHex" else "未知贴纸" })
            put("payloadText", payloadText)
        }
    }

    private fun summarizeNdef(message: NdefMessage): Triple<String, String, String> {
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
                Triple("raw", "外部记录 · $ext", ext)
            }
            else -> Triple("raw", "原始 NDEF (${message.toByteArray().size} B)", "")
        }
    }

    private fun extractWifiSsid(data: ByteArray): String = extractWifiCredentials(data).first

    fun extractWifiCredentials(data: ByteArray): Pair<String, String> {
        var ssid = ""
        var pass = ""
        var i = 0
        while (i + 4 <= data.size) {
            val type = ((data[i].toInt() and 0xFF) shl 8) or (data[i + 1].toInt() and 0xFF)
            val len = ((data[i + 2].toInt() and 0xFF) shl 8) or (data[i + 3].toInt() and 0xFF)
            i += 4
            if (i + len > data.size) break
            when (type) {
                0x100E -> {
                    val (innerSsid, innerPass) = extractWifiCredentials(data.copyOfRange(i, i + len))
                    if (innerSsid.isNotEmpty()) ssid = innerSsid
                    if (innerPass.isNotEmpty()) pass = innerPass
                }
                0x1045 -> ssid = String(data, i, len, StandardCharsets.UTF_8)
                0x1027 -> pass = String(data, i, len, StandardCharsets.UTF_8)
            }
            i += len
        }
        return ssid to pass
    }
}
