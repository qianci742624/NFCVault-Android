package com.nfcvault.app

import android.nfc.Tag
import android.nfc.TagLostException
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

    internal const val MAX_SCRIPT_COMMANDS = 64

    internal fun parseScriptLines(commandsText: String): List<String> =
        commandsText.lines()
            .map { it.substringBefore("#").substringBefore("//").trim() }
            .filter { it.isNotEmpty() }

    internal fun isSuccessStatusWord(sw: String): Boolean {
        val clean = sw.trim().uppercase()
        if (clean.length != 4) return false
        return clean == "9000" || clean.startsWith("61") || clean.startsWith("62") || clean.startsWith("63")
    }

    internal fun summarizeCommandResults(protocolLabel: String, results: JSONArray): Pair<Boolean, String> {
        val total = results.length()
        var transportOk = 0
        var fullyOk = 0
        for (i in 0 until total) {
            val item = results.optJSONObject(i) ?: continue
            if (item.optBoolean("ok")) {
                transportOk += 1
                if (!item.has("swOk") || item.optBoolean("swOk", true)) {
                    fullyOk += 1
                }
            }
        }
        val ok = fullyOk > 0
        val msg = when {
            fullyOk == total && total > 0 -> "$protocolLabel 执行完成（共 $total 条，全部成功）"
            fullyOk > 0 -> "$protocolLabel 部分成功（成功 $fullyOk/$total 条）"
            transportOk > 0 -> "$protocolLabel 通信完成，但状态字返回错误（0/$total 条成功）"
            else -> "$protocolLabel 执行失败（0/$total 条成功）"
        }
        return ok to msg
    }

    private fun parseHexCmd(line: String): ByteArray? = HexUtils.hexToBytesOrNull(line)

    private fun runCommandLoop(
        lines: List<String>,
        includeSw: Boolean,
        timeoutErrorFallback: String,
        transceive: (ByteArray) -> ByteArray?,
    ): JSONArray {
        val results = JSONArray()
        for (line in lines) {
            val bytes = parseHexCmd(line)
            if (bytes == null) {
                results.put(JSONObject().put("tx", line).put("ok", false).put("error", "十六进制格式错误"))
                continue
            }
            val t0 = SystemClock.elapsedRealtime()
            try {
                val rx = transceive(bytes) ?: ByteArray(0)
                val dt = SystemClock.elapsedRealtime() - t0
                val sw = if (includeSw && rx.size >= 2) {
                    String.format("%02X%02X", rx[rx.size - 2].toInt() and 0xFF, rx[rx.size - 1].toInt() and 0xFF)
                } else ""
                results.put(JSONObject().apply {
                    put("tx", NdefCodec.bytesToHex(bytes, " "))
                    put("rx", NdefCodec.bytesToHex(rx, " "))
                    put("sw", sw)
                    if (includeSw) put("swOk", isSuccessStatusWord(sw))
                    put("ms", dt)
                    put("ok", true)
                })
            } catch (e: TagLostException) {
                val dt = SystemClock.elapsedRealtime() - t0
                results.put(JSONObject().apply {
                    put("tx", NdefCodec.bytesToHex(bytes, " "))
                    put("rx", "")
                    put("ms", dt)
                    put("ok", false)
                    put("error", "卡片已移开，指令中止")
                })
                break
            } catch (e: Exception) {
                val dt = SystemClock.elapsedRealtime() - t0
                results.put(JSONObject().apply {
                    put("tx", NdefCodec.bytesToHex(bytes, " "))
                    put("rx", "")
                    put("ms", dt)
                    put("ok", false)
                    put("error", e.message ?: timeoutErrorFallback)
                })
            }
        }
        return results
    }

    fun executeScript(tag: Tag, protocol: String, commandsText: String): JSONObject {
        val lines = parseScriptLines(commandsText)
        if (lines.isEmpty()) return fail("请输入至少一条十六进制指令（每行一条）")
        if (lines.size > MAX_SCRIPT_COMMANDS) {
            return fail("单次脚本最多支持 $MAX_SCRIPT_COMMANDS 条指令（当前 ${lines.size} 条）")
        }

        val uidHex = NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":")
        val useNfcA = protocol.equals("nfca", ignoreCase = true)

        if (useNfcA) {
            val nfcA = NfcA.get(tag) ?: return fail("当前卡片不支持 NfcA 透传")
            return try {
                nfcA.connect()
                nfcA.timeout = 1500
                val results = runCommandLoop(lines, includeSw = false, timeoutErrorFallback = "无应答") {
                    nfcA.transceive(it)
                }
                val (anyOk, summaryMsg) = summarizeCommandResults("NfcA 指令", results)
                JSONObject().apply {
                    put("ok", anyOk)
                    put("tool", "raw_apdu")
                    put("protocol", "NfcA")
                    put("uid", uidHex)
                    put("results", results)
                    put("message", summaryMsg)
                }
            } catch (e: Exception) {
                fail("NfcA 连接失败：${e.message ?: "请贴稳卡片"}")
            } finally {
                try { nfcA.close() } catch (_: Exception) { /* close() cleanup */ }
            }
        }

        val iso = IsoDep.get(tag) ?: return fail("当前卡片不支持 ISO-DEP APDU（可切换到 NfcA 模式）")
        return try {
            iso.connect()
            iso.timeout = 1800
            val results = runCommandLoop(lines, includeSw = true, timeoutErrorFallback = "超时或断开") {
                iso.transceive(it)
            }
            val (anyOk, summaryMsg) = summarizeCommandResults("ISO-DEP APDU", results)
            JSONObject().apply {
                put("ok", anyOk)
                put("tool", "raw_apdu")
                put("protocol", "ISO-DEP")
                put("uid", uidHex)
                put("results", results)
                put("message", summaryMsg)
            }
        } catch (e: Exception) {
            fail("ISO-DEP 连接失败：${e.message ?: "请贴稳卡片"}")
        } finally {
            try { iso.close() } catch (_: Exception) { /* close() cleanup */ }
        }
    }

    private fun fail(msg: String): JSONObject = HexUtils.failJson(msg)
}
