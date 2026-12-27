package com.nfcvault.app

import android.nfc.Tag
import android.nfc.tech.IsoDep
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

/**
 * 交通卡 / 银行卡 (ISO-DEP / PBOC / EMV) 余额与刷卡流水读取器：
 * 同时返回脱敏值与分组完整值，前端默认脱敏隐藏，由用户手动点击眼睛图标切换明文。
 */
object TransitCardReader {

    private data class CardAppSpec(
        val name: String,
        val kind: String, // "transit" | "bank"
        val aidHex: String,
        val isPbocTransit: Boolean = true,
    )

    private val KNOWN_APPS = listOf(
        CardAppSpec("全国交通联合 (T-Union)", "transit", "A000000632010105", true),
        CardAppSpec("北京市政交通一卡通", "transit", "A00000000386980701", true),
        CardAppSpec("深圳通", "transit", "535A542E57414C4C45542E454E56", true),
        CardAppSpec("羊城通 / 岭南通", "transit", "5943542E55534552", true),
        CardAppSpec("岭南通", "transit", "5041592E4150504C49434154494F4E", true),
        CardAppSpec("武汉通", "transit", "41502E5748435443", true),
        CardAppSpec("银联借记卡 (PBOC)", "bank", "A000000333010101", false),
        CardAppSpec("银联信用卡 (PBOC)", "bank", "A000000333010102", false),
        CardAppSpec("银联准贷记卡 (PBOC)", "bank", "A000000333010103", false),
        CardAppSpec("Visa 银行卡", "bank", "A0000000031010", false),
        CardAppSpec("Mastercard 银行卡", "bank", "A0000000041010", false),
    )

    private fun hexToBytes(hex: String): ByteArray {
        val c = hex.replace(Regex("[^0-9a-fA-F]"), "")
        return ByteArray(c.length / 2) { i -> c.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
    }

    private fun isOk(resp: ByteArray?): Boolean =
        resp != null && resp.size >= 2 &&
            (resp[resp.size - 2].toInt() and 0xFF) == 0x90 &&
            (resp[resp.size - 1].toInt() and 0xFF) == 0x00

    private fun selectAid(iso: IsoDep, aidHex: String): ByteArray? {
        val aid = hexToBytes(aidHex)
        val cmd = ByteArray(5 + aid.size + 1)
        cmd[0] = 0x00
        cmd[1] = 0xA4.toByte()
        cmd[2] = 0x04
        cmd[3] = 0x00
        cmd[4] = aid.size.toByte()
        System.arraycopy(aid, 0, cmd, 5, aid.size)
        cmd[cmd.size - 1] = 0x00
        return try { iso.transceive(cmd) } catch (_: Exception) { null }
    }

    private fun formatYuan(fen: Long): String {
        val sign = if (fen < 0) "-" else ""
        val abs = kotlin.math.abs(fen)
        return String.format(Locale.US, "%s¥%d.%02d", sign, abs / 100, abs % 100)
    }

    private fun groupCardNo(raw: String): String {
        val digits = raw.filter { it.isDigit() }
        if (digits.isEmpty()) return ""
        return digits.chunked(4).joinToString(" ")
    }

    private fun maskCardNo(raw: String): String {
        val digits = raw.filter { it.isDigit() }
        if (digits.length <= 8) return digits
        return "${digits.take(4)} •••• •••• ${digits.takeLast(4)}"
    }

    private fun maskUid(uidHex: String): String {
        val parts = uidHex.split(":").filter { it.isNotBlank() }
        if (parts.size <= 2) return uidHex
        return "••:••:${parts.takeLast(2).joinToString(":")}"
    }

    private fun maskExpiry(exp: String): String {
        if (exp.isBlank() || exp == "—") return "—"
        return if (exp.length >= 10) "••••-••-••" else "••••-••"
    }

    /**
     * Lightweight auto-probe used by NdefCodec.inspectTag() on Read tab:
     * returns JSONObject if a supported transit or bank card is recognized, null otherwise.
     */
    fun tryReadQuick(tag: Tag): JSONObject? {
        val res = readCard(tag)
        return if (res.optBoolean("ok")) res else null
    }

    fun readCard(tag: Tag): JSONObject {
        val iso = IsoDep.get(tag)
            ?: return fail("该卡片不支持 ISO-DEP（请贴近交通联合公交卡或芯片银行卡）")
        val uidHex = NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":")

        return try {
            iso.connect()
            iso.timeout = 1800

            var matched: CardAppSpec? = null
            var selectResp: ByteArray? = null
            for (spec in KNOWN_APPS) {
                val r = selectAid(iso, spec.aidHex)
                if (isOk(r)) {
                    matched = spec
                    selectResp = r
                    break
                }
            }

            if (matched == null) {
                val r1001 = try {
                    iso.transceive(byteArrayOf(0x00, 0xA4.toByte(), 0x00, 0x00, 0x02, 0x10, 0x01))
                } catch (_: Exception) { null }
                if (isOk(r1001)) {
                    matched = CardAppSpec("通用 PBOC 交通卡 (1001)", "transit", "1001", true)
                    selectResp = r1001
                }
            }

            if (matched == null) {
                return fail("已连接 ISO-DEP 卡（UID $uidHex），但未匹配到标准交通卡或银行卡应用")
            }

            if (matched.kind == "transit") {
                return parseTransitCard(iso, matched, uidHex)
            }
            return parseBankCard(iso, matched, selectResp ?: ByteArray(0), uidHex)
        } catch (e: Exception) {
            fail("读取卡片失败：${e.message ?: "请保持卡片贴合 1 秒"}")
        } finally {
            try { iso.close() } catch (_: Exception) {}
        }
    }

    private fun parseTransitCard(iso: IsoDep, spec: CardAppSpec, uidHex: String): JSONObject {
        var balanceFen: Long? = null
        for (p2 in byteArrayOf(0x02, 0x01)) {
            val resp = try {
                iso.transceive(byteArrayOf(0x80.toByte(), 0x5C, 0x00, p2, 0x04))
            } catch (_: Exception) { null }
            if (isOk(resp) && resp != null && resp.size >= 6) {
                val raw = ((resp[0].toLong() and 0xFF) shl 24) or
                    ((resp[1].toLong() and 0xFF) shl 16) or
                    ((resp[2].toLong() and 0xFF) shl 8) or
                    (resp[3].toLong() and 0xFF)
                balanceFen = if (raw >= 0x80000000L) raw - 0x80000000L else raw
                break
            }
        }

        var rawDigits = ""
        var expiryText = ""
        val f15 = try {
            iso.transceive(byteArrayOf(0x00, 0xB0.toByte(), 0x95.toByte(), 0x00, 0x00))
        } catch (_: Exception) { null }
        if (isOk(f15) && f15 != null && f15.size >= 22) {
            val hex = NdefCodec.bytesToHex(f15.copyOf(f15.size - 2), "")
            if (hex.length >= 40) {
                rawDigits = hex.substring(20, 40).filter { it.isDigit() }
            }
            if (hex.length >= 56) {
                val exp = hex.substring(48, 56)
                if (exp.all { it.isDigit() } && exp.startsWith("20")) {
                    expiryText = "${exp.substring(0, 4)}-${exp.substring(4, 6)}-${exp.substring(6, 8)}"
                }
            }
        }

        val logsArr = JSONArray()
        for (rec in 1..10) {
            val r = try {
                iso.transceive(byteArrayOf(0x00, 0xB2.toByte(), rec.toByte(), 0xC4.toByte(), 0x00))
            } catch (_: Exception) { null }
            if (!isOk(r) || r == null || r.size < 25) break
            val amountFen = ((r[5].toLong() and 0xFF) shl 24) or
                ((r[6].toLong() and 0xFF) shl 16) or
                ((r[7].toLong() and 0xFF) shl 8) or
                (r[8].toLong() and 0xFF)
            if (amountFen == 0L && r[16].toInt() == 0) continue
            val txTypeByte = r[9].toInt() and 0xFF
            val isTopUp = txTypeByte == 0x02 || txTypeByte == 0x01
            val dateHex = NdefCodec.bytesToHex(r.copyOfRange(16, 20), "")
            val timeHex = NdefCodec.bytesToHex(r.copyOfRange(20, 23), "")
            val timeStr = if (dateHex.length == 8 && timeHex.length == 6) {
                "${dateHex.substring(0, 4)}-${dateHex.substring(4, 6)}-${dateHex.substring(6, 8)} " +
                    "${timeHex.substring(0, 2)}:${timeHex.substring(2, 4)}"
            } else "$dateHex $timeHex"

            logsArr.put(JSONObject().apply {
                put("type", if (isTopUp) "充值" else "消费")
                put("isTopUp", isTopUp)
                put("amount", (if (isTopUp) "+" else "-") + formatYuan(amountFen))
                put("time", timeStr)
                put("terminal", NdefCodec.bytesToHex(r.copyOfRange(10, 16), ""))
            })
        }

        val maskedNo = if (rawDigits.isNotEmpty()) maskCardNo(rawDigits) else "未公开卡号"
        val fullNo = if (rawDigits.isNotEmpty()) groupCardNo(rawDigits) else "未公开卡号"
        val expFull = expiryText.ifEmpty { "—" }

        return JSONObject().apply {
            put("ok", true)
            put("tool", "transit_read")
            put("cardKind", "transit")
            put("cardName", spec.name)
            put("uid", uidHex)
            put("uidMasked", maskUid(uidHex))
            put("cardNumber", maskedNo)
            put("cardNumberMasked", maskedNo)
            put("cardNumberFull", fullNo)
            put("hasCardNumber", rawDigits.isNotEmpty())
            put("expiry", expFull)
            put("expiryMasked", maskExpiry(expFull))
            put("hasOfflineBalance", balanceFen != null)
            put("balance", balanceFen?.let { formatYuan(it) } ?: "")
            put("balanceNote", if (balanceFen != null) "电子钱包实时余额" else "未能读取脱机余额")
            put("logs", logsArr)
            put("message", "已读取「${spec.name}」")
        }
    }

    private fun parseBankCard(iso: IsoDep, spec: CardAppSpec, fci: ByteArray, uidHex: String): JSONObject {
        var ecBalance: String? = null
        val ecResp = try {
            iso.transceive(byteArrayOf(0x80.toByte(), 0xCA.toByte(), 0x9F.toByte(), 0x79, 0x00))
        } catch (_: Exception) { null }
        if (isOk(ecResp) && ecResp != null && ecResp.size >= 11) {
            val hex = NdefCodec.bytesToHex(ecResp.copyOf(ecResp.size - 2), "")
            val idx = hex.indexOf("9F7906")
            if (idx >= 0 && idx + 18 <= hex.length) {
                val fen = hex.substring(idx + 6, idx + 18).toLongOrNull()
                if (fen != null) ecBalance = formatYuan(fen)
            }
        }

        var rawPan = ""
        var expiry = ""
        outer@ for (sfi in 1..3) {
            val p2 = ((sfi shl 3) or 0x04).toByte()
            for (rec in 1..4) {
                val r = try {
                    iso.transceive(byteArrayOf(0x00, 0xB2.toByte(), rec.toByte(), p2, 0x00))
                } catch (_: Exception) { null }
                if (!isOk(r) || r == null) continue
                val hex = NdefCodec.bytesToHex(r.copyOf(r.size - 2), "")
                if (rawPan.isEmpty()) {
                    val mPan = Regex("5A(0[89A])([0-9A-F]{16,20})").find(hex)
                    if (mPan != null) {
                        val lenBytes = mPan.groupValues[1].toInt(16)
                        val candidate = mPan.groupValues[2].take(lenBytes * 2).trimEnd('F')
                        if (candidate.length >= 12 && candidate.all { it.isDigit() }) {
                            rawPan = candidate
                        }
                    }
                }
                if (expiry.isEmpty()) {
                    val mExp = Regex("5F2403([0-9]{6})").find(hex)
                    if (mExp != null) {
                        val e6 = mExp.groupValues[1]
                        expiry = "20${e6.substring(0, 2)}-${e6.substring(2, 4)}"
                    }
                }
                if (rawPan.isNotEmpty() && expiry.isNotEmpty()) break@outer
            }
        }

        val maskedNo = if (rawPan.isNotEmpty()) maskCardNo(rawPan) else "银行卡脱敏保护中"
        val fullNo = if (rawPan.isNotEmpty()) groupCardNo(rawPan) else "银行卡脱敏保护中"
        val expFull = expiry.ifEmpty { "—" }

        return JSONObject().apply {
            put("ok", true)
            put("tool", "transit_read")
            put("cardKind", "bank")
            put("cardName", spec.name)
            put("uid", uidHex)
            put("uidMasked", maskUid(uidHex))
            put("cardNumber", maskedNo)
            put("cardNumberMasked", maskedNo)
            put("cardNumberFull", fullNo)
            put("hasCardNumber", rawPan.isNotEmpty())
            put("expiry", expFull)
            put("expiryMasked", maskExpiry(expFull))
            put("hasOfflineBalance", ecBalance != null)
            put("balance", ecBalance ?: "")
            put("balanceNote", if (ecBalance != null) "芯片电子现金余额" else "芯片银行卡 · 主账户余额需发卡行在线查询")
            put("logs", JSONArray())
            put("message", "已识别「${spec.name}」")
        }
    }

    private fun fail(msg: String): JSONObject = JSONObject().apply {
        put("ok", false)
        put("message", msg)
    }
}
