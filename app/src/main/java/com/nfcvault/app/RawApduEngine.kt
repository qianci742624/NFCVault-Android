package com.nfcvault.app

import android.nfc.Tag
import android.nfc.tech.IsoDep
import android.nfc.tech.NfcA
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject

/**
 * 底层 Raw APDU / NfcA 指令收发调试台：
 * 按顺序发送多条十六进制指令，记录每条应答报文、状态字 SW 与毫秒级耗时。
 */
object RawApduEngine {

    private fun parseHexCmd(line: String): ByteArray? {
        val clean = line.replace(Regex("[^0-9a-fA-F]"), "")
        if (clean.isEmpty() || clean.length % 2 != 0) return null
        return ByteArray(clean.length / 2) { i ->
            clean.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
    }

    fun executeScript(tag: Tag, protocol: String, commandsText: String): JSONObject {
        val lines = commandsText.lines()
            .map { it.substringBefore("#").substringBefore("//").trim() }
            .filter { it.isNotEmpty() }
        if (lines.isEmpty()) return fail("请输入至少一条十六进制指令（每行一条）")

        val uidHex = NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":")
        val useNfcA = protocol.equals("nfca", ignoreCase = true)
        val results = JSONArray()

        if (useNfcA) {
            val nfcA = NfcA.get(tag) ?: return fail("当前卡片不支持 NfcA 透传")
            return try {
                nfcA.connect()
                nfcA.timeout = 1500
                for (line in lines) {
                    val bytes = parseHexCmd(line)
                    if (bytes == null) {
                        results.put(JSONObject().put("tx", line).put("ok", false).put("error", "十六进制格式错误"))
                        continue
                    }
                    val t0 = SystemClock.elapsedRealtime()
                    try {
                        val rx = nfcA.transceive(bytes) ?: ByteArray(0)
                        val dt = SystemClock.elapsedRealtime() - t0
                        results.put(JSONObject().apply {
                            put("tx", NdefCodec.bytesToHex(bytes, " "))
                            put("rx", NdefCodec.bytesToHex(rx, " "))
                            put("sw", "")
                            put("ms", dt)
                            put("ok", true)
                        })
                    } catch (e: Exception) {
                        val dt = SystemClock.elapsedRealtime() - t0
                        results.put(JSONObject().apply {
                            put("tx", NdefCodec.bytesToHex(bytes, " "))
                            put("rx", "")
                            put("ms", dt)
                            put("ok", false)
                            put("error", e.message ?: "无应答")
                        })
                    }
                }
                JSONObject().apply {
                    put("ok", true)
                    put("tool", "raw_apdu")
                    put("protocol", "NfcA")
                    put("uid", uidHex)
                    put("results", results)
                    put("message", "NfcA 指令执行完成（共 ${results.length()} 条）")
                }
            } catch (e: Exception) {
                fail("NfcA 连接失败：${e.message ?: "请贴稳卡片"}")
            } finally {
                try { nfcA.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
            }
        }

        val iso = IsoDep.get(tag) ?: return fail("当前卡片不支持 ISO-DEP APDU（可切换到 NfcA 模式）")
        return try {
            iso.connect()
            iso.timeout = 1800
            for (line in lines) {
                val bytes = parseHexCmd(line)
                if (bytes == null) {
                    results.put(JSONObject().put("tx", line).put("ok", false).put("error", "十六进制格式错误"))
                    continue
                }
                val t0 = SystemClock.elapsedRealtime()
                try {
                    val rx = iso.transceive(bytes) ?: ByteArray(0)
                    val dt = SystemClock.elapsedRealtime() - t0
                    val sw = if (rx.size >= 2) {
                        String.format("%02X%02X", rx[rx.size - 2].toInt() and 0xFF, rx[rx.size - 1].toInt() and 0xFF)
                    } else ""
                    results.put(JSONObject().apply {
                        put("tx", NdefCodec.bytesToHex(bytes, " "))
                        put("rx", NdefCodec.bytesToHex(rx, " "))
                        put("sw", sw)
                        put("ms", dt)
                        put("ok", true)
                    })
                } catch (e: Exception) {
                    val dt = SystemClock.elapsedRealtime() - t0
                    results.put(JSONObject().apply {
                        put("tx", NdefCodec.bytesToHex(bytes, " "))
                        put("rx", "")
                        put("ms", dt)
                        put("ok", false)
                        put("error", e.message ?: "超时或断开")
                    })
                }
            }
            JSONObject().apply {
                put("ok", true)
                put("tool", "raw_apdu")
                put("protocol", "ISO-DEP")
                put("uid", uidHex)
                put("results", results)
                put("message", "ISO-DEP APDU 执行完成（共 ${results.length()} 条）")
            }
        } catch (e: Exception) {
            fail("ISO-DEP 连接失败：${e.message ?: "请贴稳卡片"}")
        } finally {
            try { iso.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
        }
    }

    private fun fail(msg: String): JSONObject = JSONObject().apply {
        put("ok", false)
        put("message", msg)
    }
}
