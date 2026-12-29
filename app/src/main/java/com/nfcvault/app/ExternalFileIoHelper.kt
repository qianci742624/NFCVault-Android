package com.nfcvault.app

import android.content.ContentResolver
import android.net.Uri
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream

/**
 * Stateless bounded SAF file import/export validation helper for .mfd, .bin, .csv, and .dic files.
 */
internal object ExternalFileIoHelper {

    private const val TEXT_MAX_BYTES = 512 * 1024
    private const val MFD_MAX_BYTES = 4096
    private const val NTAG_BIN_MAX_BYTES = 1024

    internal fun readUtf8Bounded(stream: InputStream, maxBytes: Int = TEXT_MAX_BYTES): String {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(8192)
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
        val bytes = out.toByteArray()
        var validLen = bytes.size
        if (total >= maxBytes && validLen > 0) {
            var tailStart = validLen - 1
            while (tailStart > 0 && tailStart >= validLen - 4 && (bytes[tailStart].toInt() and 0xC0) == 0x80) {
                tailStart -= 1
            }
            val lead = bytes[tailStart].toInt() and 0xFF
            val expectedLen = when {
                (lead and 0x80) == 0 -> 1
                (lead and 0xE0) == 0xC0 -> 2
                (lead and 0xF0) == 0xE0 -> 3
                (lead and 0xF8) == 0xF0 -> 4
                else -> 1
            }
            if (validLen - tailStart < expectedLen) validLen = tailStart
        }
        return String(bytes, 0, validLen, Charsets.UTF_8)
    }

    internal fun readBytesStrictLimit(stream: InputStream, maxBytes: Int, overflowMessage: String): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(1024)
        var total = 0
        while (true) {
            val n = stream.read(buf)
            if (n < 0) break
            if (n == 0) continue
            total += n
            if (total > maxBytes) {
                throw IllegalArgumentException(overflowMessage)
            }
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    internal fun parseM1DictKeys(raw: String): List<String> {
        val imported = mutableListOf<String>()
        for (line in raw.lineSequence()) {
            val stripped = line.substringBefore("#").substringBefore("//").trim()
            if (stripped.isEmpty()) continue
            for (tok in stripped.split(Regex("""[\s,;]+"""))) {
                val clean = tok.replace(Regex("[^0-9a-fA-F]"), "").uppercase()
                if (clean.length == 12) imported.add(clean)
            }
        }
        return imported
    }

    internal fun validateMfdDumpBytes(bytes: ByteArray): Pair<String, Int> {
        if (bytes.size !in setOf(1024, 2048, 4096)) {
            throw IllegalArgumentException("文件大小 ${bytes.size} B 非标准 M1 Dump（仅支持 1024B / 2048B / 4096B）")
        }
        val uidHex = NdefCodec.bytesToHex(bytes.copyOfRange(0, 4), ":")
        return uidHex to bytes.size
    }

    internal fun validateNtagBinBytes(bytes: ByteArray): Int {
        if (bytes.size > NTAG_BIN_MAX_BYTES) {
            throw IllegalArgumentException("文件超过 1024 B，非标准 NTAG/Ultralight 内存转储")
        }
        if (bytes.size < 16 || bytes.size % 4 != 0) {
            throw IllegalArgumentException("文件大小 ${bytes.size} B 非 4 字节页对齐的 NTAG 转储")
        }
        return bytes.size / 4
    }

    fun importM1Dict(resolver: ContentResolver, uri: Uri, store: VaultStore): JSONObject = try {
        val raw = resolver.openInputStream(uri)?.use { readUtf8Bounded(it, TEXT_MAX_BYTES) } ?: ""
        val imported = parseM1DictKeys(raw)
        if (imported.isEmpty()) {
            JSONObject().put("ok", false).put("message", "文件中未找到有效的 12 位十六进制 M1 密钥")
        } else {
            val existing = store.getM1CustomKeysList()
            val allDistinct = (existing + imported).distinct()
            val truncated = allDistinct.size > 512
            val merged = allDistinct.take(512)
            val netAdded = (merged.size - existing.size).coerceAtLeast(0)
            store.setM1CustomKeys(merged, store.isM1UseDefaultKeys())
            val truncNote = if (truncated) "，超出 512 条上限部分已截断" else ""
            JSONObject()
                .put("ok", true)
                .put("added", netAdded)
                .put("total", merged.size)
                .put("truncated", truncated)
                .put("keys", JSONArray(merged))
                .put("message", "已导入 ${imported.distinct().size} 条密钥（新增 $netAdded 条，当前自定义库共 ${merged.size} 条$truncNote）")
        }
    } catch (e: Exception) {
        JSONObject().put("ok", false).put("message", "读取密钥字典失败：${e.message ?: "格式异常"}")
    }

    fun exportM1Dict(resolver: ContentResolver, uri: Uri, store: VaultStore): JSONObject = try {
        val keys = store.getM1CustomKeysList()
        val text = buildString {
            append("# NFCVault X MIFARE Classic Custom Key Dictionary\n")
            for (k in keys) append(k).append("\n")
        }
        resolver.openOutputStream(uri)?.use { it.write(text.toByteArray(Charsets.UTF_8)) }
            ?: throw IOException("无法打开写入流")
        JSONObject().put("ok", true).put("exported", true).put("message", "已导出 ${keys.size} 条自定义密钥")
    } catch (e: Exception) {
        JSONObject().put("ok", false).put("message", "导出密钥字典失败：${e.message ?: "写入异常"}")
    }

    fun exportMfd(resolver: ContentResolver, uri: Uri, bytes: ByteArray): JSONObject = try {
        resolver.openOutputStream(uri)?.use { it.write(bytes) } ?: throw IOException("无法打开写入流")
        JSONObject().put("ok", true).put("action", "export").put("size", bytes.size)
            .put("message", "已导出标准 M1 Dump（${bytes.size} B）")
    } catch (e: Exception) {
        JSONObject().put("ok", false).put("action", "export")
            .put("message", "导出 .mfd 失败：${e.message ?: "存储写入异常"}")
    }

    fun importMfd(resolver: ContentResolver, uri: Uri): JSONObject = try {
        val bytes = resolver.openInputStream(uri)?.use {
            readBytesStrictLimit(it, MFD_MAX_BYTES, "文件体积超过 4096 B，非标准 M1 Dump（仅支持 1024B / 2048B / 4096B）")
        } ?: throw IOException("无法读取文件")
        val (uidHex, size) = validateMfdDumpBytes(bytes)
        JSONObject().apply {
            put("ok", true)
            put("action", "import")
            put("size", size)
            put("uid", uidHex)
            put("dumpBase64", Base64.encodeToString(bytes, Base64.NO_WRAP))
            put("message", "已导入 .mfd Dump（$size B · UID $uidHex）")
        }
    } catch (e: Exception) {
        JSONObject().put("ok", false).put("action", "import").put("message", e.message ?: "导入 .mfd 失败")
    }

    fun exportNtagBin(resolver: ContentResolver, uri: Uri, bytes: ByteArray): JSONObject = try {
        resolver.openOutputStream(uri)?.use { it.write(bytes) } ?: throw IOException("无法打开写入流")
        JSONObject().put("ok", true).put("action", "export").put("size", bytes.size)
            .put("message", "已导出 NTAG 内存转储（${bytes.size} B）")
    } catch (e: Exception) {
        JSONObject().put("ok", false).put("action", "export")
            .put("message", "导出 .bin 失败：${e.message ?: "存储写入异常"}")
    }

    fun importNtagBin(resolver: ContentResolver, uri: Uri): JSONObject = try {
        val bytes = resolver.openInputStream(uri)?.use {
            readBytesStrictLimit(it, NTAG_BIN_MAX_BYTES, "文件超过 1024 B，非标准 NTAG/Ultralight 内存转储")
        } ?: throw IOException("无法读取文件")
        val pages = validateNtagBinBytes(bytes)
        JSONObject().apply {
            put("ok", true)
            put("action", "import")
            put("size", bytes.size)
            put("pages", pages)
            put("dumpBase64", Base64.encodeToString(bytes, Base64.NO_WRAP))
            put("message", "已载入 NTAG .bin（${bytes.size} B · 共 $pages 页），点击「安全回写用户页」贴卡写入")
        }
    } catch (e: Exception) {
        JSONObject().put("ok", false).put("action", "import").put("message", e.message ?: "导入 .bin 失败")
    }

    fun exportSerialCsv(resolver: ContentResolver, uri: Uri, text: String): JSONObject = try {
        resolver.openOutputStream(uri)?.use { out ->
            out.write(byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte()))
            out.write(text.toByteArray(Charsets.UTF_8))
        } ?: throw IOException("无法打开写入流")
        JSONObject().put("ok", true).put("action", "export").put("message", "已导出批量写入清单 (.csv)")
    } catch (e: Exception) {
        JSONObject().put("ok", false).put("action", "export")
            .put("message", "导出 CSV 失败：${e.message ?: "存储写入异常"}")
    }

    fun importSerialCsv(resolver: ContentResolver, uri: Uri): JSONObject = try {
        val raw = resolver.openInputStream(uri)?.use { readUtf8Bounded(it, TEXT_MAX_BYTES) }
            ?: throw IOException("无法读取 CSV 文件")
        JSONObject().apply {
            put("ok", true)
            put("action", "import")
            put("csvText", raw)
            put("message", "已读取 CSV 文件")
        }
    } catch (e: Exception) {
        JSONObject().put("ok", false).put("action", "import").put("message", "导入 CSV 失败：${e.message ?: "文件读取异常"}")
    }
}
