package com.nfcvault.app

import android.util.Log
import android.nfc.Tag
import android.nfc.TagLostException
import android.nfc.tech.IsoDep
import android.nfc.tech.NfcA
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

/**
 * 交通卡 / 银行卡 (ISO-DEP / PBOC / EMV) 余额与刷卡流水读取器：
 * 1. 内置 ISO 7816-4 智能收发（自动处理 61 xx GET RESPONSE 与 6C xx 精确 Le 重发），大幅提升国产银联卡读出率；
 * 2. 优先读取 PPSE (2PAY.SYS.DDF01) 动态枚举卡片真实应用 AID，覆盖银联闪付、多币种卡、Visa/Mastercard/Amex/JCB；
 * 3. 读取银联 PBOC 电子现金余额 (9F79)、上限 (9F77)、单笔限额 (9F78)、币种 (9F51) 与 9F4D 脱机流水；
 * 4. 覆盖交通联合 (T-Union) 及国内常见城市 PBOC 公交卡；同时返回脱敏与分组明文字段供前端按眼睛图标切换。
 */
object TransitCardReader {

    private const val TAG = "TransitCardReader"

    private data class CardAppSpec(
        val name: String,
        val kind: String, // "transit" | "bank"
        val aidHex: String,
    )

    private val TRANSIT_APPS = listOf(
        CardAppSpec("全国交通联合 (T-Union)", "transit", "A000000632010105"),
        CardAppSpec("北京市政交通一卡通", "transit", "A00000000386980701"),
        CardAppSpec("深圳通", "transit", "535A542E57414C4C45542E454E56"),
        CardAppSpec("羊城通 / 岭南通", "transit", "5943542E55534552"),
        CardAppSpec("岭南通", "transit", "5041592E4150504C49434154494F4E"),
        CardAppSpec("武汉通", "transit", "41502E5748435443"),
        CardAppSpec("苏州市民卡", "transit", "53555A484F55"),
        CardAppSpec("南京市民卡 / 金陵通", "transit", "A00000000386980703"),
        CardAppSpec("杭州通", "transit", "A00000000386980702"),
        CardAppSpec("成都天府通", "transit", "5446542E55534552"),
        CardAppSpec("西安长安通", "transit", "A00000000386980704"),
    )

    private val BANK_FALLBACK_APPS = listOf(
        CardAppSpec("银联借记卡 (PBOC)", "bank", "A000000333010101"),
        CardAppSpec("银联信用卡 (PBOC)", "bank", "A000000333010102"),
        CardAppSpec("银联准贷记卡 (PBOC)", "bank", "A000000333010103"),
        CardAppSpec("银联电子现金 / 闪付 (PBOC)", "bank", "A000000333010106"),
        CardAppSpec("Visa 银行卡", "bank", "A0000000031010"),
        CardAppSpec("Visa Electron", "bank", "A0000000032010"),
        CardAppSpec("Mastercard 银行卡", "bank", "A0000000041010"),
        CardAppSpec("Maestro 银行卡", "bank", "A0000000043060"),
        CardAppSpec("American Express", "bank", "A00000002501"),
        CardAppSpec("JCB 银行卡", "bank", "A0000000651010"),
    )

    private const val PPSE_AID = "325041592E5359532E4444463031" // 2PAY.SYS.DDF01

    private fun hexToBytes(hex: String): ByteArray {
        val c = hex.replace(Regex("[^0-9a-fA-F]"), "")
        return ByteArray(c.length / 2) { i -> c.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
    }

    private fun isOk(resp: ByteArray?): Boolean =
        resp != null && resp.size >= 2 &&
            (resp[resp.size - 2].toInt() and 0xFF) == 0x90 &&
            (resp[resp.size - 1].toInt() and 0xFF) == 0x00

    /**
     * ISO 7816-4 smart transceive:
     * - Automatically retries with exact Le when card replies SW1 = 0x6C (wrong Le)
     * - Automatically issues GET RESPONSE (00 C0 00 00 xx) when card replies SW1 = 0x61 (more data)
     */
    internal fun transceiveSmartWith(send: (ByteArray) -> ByteArray?, cmd: ByteArray): ByteArray? {
        return try {
            var resp = send(cmd) ?: return null
            if (resp.size >= 2) {
                val sw1 = resp[resp.size - 2].toInt() and 0xFF
                val sw2 = resp[resp.size - 1].toInt() and 0xFF
                if (sw1 == 0x6C && cmd.size >= 5) {
                    val retry = cmd.copyOf()
                    retry[retry.size - 1] = sw2.toByte()
                    resp = send(retry) ?: return resp
                }
            }
            if (resp.size >= 2 && (resp[resp.size - 2].toInt() and 0xFF) == 0x61) {
                val out = java.io.ByteArrayOutputStream()
                if (resp.size > 2) out.write(resp, 0, resp.size - 2)
                var lastSw1 = 0x61
                var lastSw2 = resp[resp.size - 1].toInt() and 0xFF
                var guard = 0
                while (guard < 6) {
                    guard += 1
                    val getResp = send(byteArrayOf(0x00, 0xC0.toByte(), 0x00, 0x00, lastSw2.toByte())) ?: break
                    if (getResp.size < 2) break
                    val sw1 = getResp[getResp.size - 2].toInt() and 0xFF
                    val sw2 = getResp[getResp.size - 1].toInt() and 0xFF
                    if (getResp.size > 2) out.write(getResp, 0, getResp.size - 2)
                    lastSw1 = sw1
                    lastSw2 = sw2
                    if (sw1 == 0x61) {
                        continue
                    }
                    out.write(sw1)
                    out.write(sw2)
                    return out.toByteArray()
                }
                // Always return accumulated payload + trailing status word even if GET RESPONSE guard is exhausted
                out.write(lastSw1)
                out.write(lastSw2)
                return out.toByteArray()
            }
            resp
        } catch (e: TagLostException) {
            throw e
        } catch (_: Exception) {
            null
        }
    }

    private fun transceiveSmart(iso: IsoDep, cmd: ByteArray): ByteArray? =
        transceiveSmartWith({ iso.transceive(it) }, cmd)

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
        return transceiveSmart(iso, cmd)
    }

    private fun selectFileId(iso: IsoDep, fidHi: Int, fidLo: Int): ByteArray? {
        val cmd = byteArrayOf(0x00, 0xA4.toByte(), 0x00, 0x00, 0x02, fidHi.toByte(), fidLo.toByte(), 0x00)
        val r = transceiveSmart(iso, cmd)
        if (isOk(r)) return r
        val cmdShort = byteArrayOf(0x00, 0xA4.toByte(), 0x00, 0x00, 0x02, fidHi.toByte(), fidLo.toByte())
        return transceiveSmart(iso, cmdShort)
    }

    internal fun formatPbocTimestamp(dateHex: String, timeHex: String): String {
        if (dateHex.length == 8 && timeHex.length == 6 && dateHex.all { it.isDigit() } && timeHex.all { it.isDigit() }) {
            val year = dateHex.substring(0, 4).toIntOrNull() ?: -1
            val month = dateHex.substring(4, 6).toIntOrNull() ?: -1
            val day = dateHex.substring(6, 8).toIntOrNull() ?: -1
            val hour = timeHex.substring(0, 2).toIntOrNull() ?: -1
            val minute = timeHex.substring(2, 4).toIntOrNull() ?: -1
            val second = timeHex.substring(4, 6).toIntOrNull() ?: -1
            if (year in 1990..2099 && month in 1..12 && day in 1..31 && hour in 0..23 && minute in 0..59 && second in 0..59) {
                return "${dateHex.substring(0, 4)}-${dateHex.substring(4, 6)}-${dateHex.substring(6, 8)} " +
                    "${timeHex.substring(0, 2)}:${timeHex.substring(2, 4)}"
            }
        }
        return "时间未知"
    }

    private fun formatYuan(fen: Long, currencySymbol: String = "¥"): String {
        val sign = if (fen < 0) "-" else ""
        val abs = kotlin.math.abs(fen)
        return String.format(Locale.US, "%s%s%d.%02d", sign, currencySymbol, abs / 100, abs % 100)
    }

    private fun currencySymbolOf(codeHex: String): String = when (codeHex) {
        "0156" -> "¥"
        "0840" -> "$"
        "0978" -> "€"
        "0344" -> "HK$"
        "0826" -> "£"
        "0392" -> "JPY "
        else -> "¥"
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
     * Minimal BER-TLV flat/recursive scanner to extract all occurrences of a given hex tag (e.g. "4F", "50", "5A", "5F24", "9F79", "9F4D").
     */
    internal const val TLV_MAX_DEPTH = 8
    internal const val TLV_MAX_NODES = 256

    internal fun findTlvValues(data: ByteArray, targetTagHex: String): List<ByteArray> {
        val out = mutableListOf<ByteArray>()
        val target = targetTagHex.uppercase()
        var nodesVisited = 0
        fun walk(buf: ByteArray, start: Int, end: Int, depth: Int) {
            if (depth > TLV_MAX_DEPTH || nodesVisited >= TLV_MAX_NODES) return
            var i = start
            while (i < end && nodesVisited < TLV_MAX_NODES) {
                val b0 = buf[i].toInt() and 0xFF
                if (b0 == 0x00 || b0 == 0xFF) {
                    i += 1
                    continue
                }
                nodesVisited += 1
                val tagStart = i
                val isConstructed = (b0 and 0x20) != 0
                i += 1
                if ((b0 and 0x1F) == 0x1F) {
                    while (i < end) {
                        val next = buf[i].toInt() and 0xFF
                        i += 1
                        if ((next and 0x80) == 0) break
                    }
                }
                if (i >= end) break
                val tagHex = NdefCodec.bytesToHex(buf.copyOfRange(tagStart, i), "")
                var len = buf[i].toInt() and 0xFF
                i += 1
                if ((len and 0x80) != 0) {
                    val numBytes = len and 0x7F
                    if (numBytes == 0 || numBytes > 3 || i + numBytes > end) break
                    len = 0
                    for (k in 0 until numBytes) {
                        len = (len shl 8) or (buf[i + k].toInt() and 0xFF)
                    }
                    i += numBytes
                }
                if (len < 0 || i + len > end) break
                if (tagHex == target) {
                    out.add(buf.copyOfRange(i, i + len))
                }
                if (isConstructed && depth < TLV_MAX_DEPTH) {
                    walk(buf, i, i + len, depth + 1)
                }
                i += len
            }
        }
        walk(data, 0, data.size, 0)
        return out
    }

    internal fun extractPpseEntries(fciBody: ByteArray): List<Pair<String, String>> {
        val entries = mutableListOf<Pair<String, String>>()
        val templates = findTlvValues(fciBody, "61")
        if (templates.isNotEmpty()) {
            for (tpl in templates) {
                val aid = findTlvValues(tpl, "4F").firstOrNull()?.let { NdefCodec.bytesToHex(it, "") } ?: continue
                val lbl = findTlvValues(tpl, "50").firstOrNull()?.let {
                    String(it, Charsets.UTF_8).replace(Regex("[^\\x20-\\x7E\\u4E00-\\u9FFF]"), "").trim()
                } ?: ""
                entries.add(aid to lbl)
            }
            return entries
        }
        for (aidBytes in findTlvValues(fciBody, "4F")) {
            entries.add(NdefCodec.bytesToHex(aidBytes, "") to "")
        }
        return entries
    }

    private fun friendlyBankName(aidHex: String, appLabel: String): String {
        val u = aidHex.uppercase()
        val label = appLabel.trim()
        val base = when {
            u.startsWith("A000000333010101") -> "银联借记卡 (PBOC)"
            u.startsWith("A000000333010102") -> "银联信用卡 (PBOC)"
            u.startsWith("A000000333010103") -> "银联准贷记卡 (PBOC)"
            u.startsWith("A000000333010106") -> "银联电子现金 (PBOC)"
            u.startsWith("A000000333") -> "中国银联卡 (PBOC)"
            u.startsWith("A0000000031010") -> "Visa 银行卡"
            u.startsWith("A000000003") -> "Visa 卡片"
            u.startsWith("A0000000041010") -> "Mastercard 银行卡"
            u.startsWith("A0000000043060") -> "Maestro 银行卡"
            u.startsWith("A000000004") -> "Mastercard 卡片"
            u.startsWith("A000000025") -> "American Express"
            u.startsWith("A000000065") -> "JCB 银行卡"
            u.startsWith("A000000632") -> "全国交通联合 (T-Union)"
            else -> if (label.isNotEmpty()) label else "EMV / PBOC 芯片卡"
        }
        return if (label.isNotEmpty() && !base.contains(label, ignoreCase = true) && label.length <= 20) {
            "$base · $label"
        } else base
    }

    fun tryReadQuick(tag: Tag): JSONObject? {
        val res = readCard(tag)
        return if (res.optBoolean("ok")) res else null
    }

    fun readCard(tag: Tag): JSONObject {
        val iso = IsoDep.get(tag)
            ?: return fail("该卡片不支持 ISO-DEP（请贴近交通联合公交卡或芯片银行卡）")
        val uidHex = NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":")
        var sakHex = ""
        var atqaHex = ""
        var atsHex = ""
        try {
            NfcA.get(tag)?.let { nfcA ->
                sakHex = String.format("%02X", nfcA.sak.toInt() and 0xFF)
                atqaHex = NdefCodec.bytesToHex(nfcA.atqa, "")
            }
        } catch (e: Exception) {
            Log.w(TAG, "Read transit NfcA SAK/ATQA failed", e)
        }
        try {
            val hist = iso.historicalBytes ?: iso.hiLayerResponse
            if (hist != null && hist.isNotEmpty()) atsHex = NdefCodec.bytesToHex(hist, "")
        } catch (e: Exception) {
            Log.w(TAG, "Read transit IsoDep ATS failed", e)
        }

        fun attachRf(obj: JSONObject): JSONObject = obj.apply {
            if (sakHex.isNotEmpty()) put("sak", sakHex)
            if (atqaHex.isNotEmpty()) put("atqa", atqaHex)
            if (atsHex.isNotEmpty()) put("ats", atsHex)
        }

        return try {
            iso.connect()
            iso.timeout = 2200

            // 1. Try known China Transit Cards first (fastest path for transit cards)
            for (spec in TRANSIT_APPS) {
                val r = selectAid(iso, spec.aidHex)
                if (isOk(r)) {
                    return attachRf(parseTransitCard(iso, spec, uidHex))
                }
            }

            // 2. Try PPSE (2PAY.SYS.DDF01) to dynamically discover real AIDs on Bank / Co-branded / Multi-App cards!
            val ppseResp = selectAid(iso, PPSE_AID)
            if (isOk(ppseResp) && ppseResp != null && ppseResp.size > 2) {
                val fciBody = ppseResp.copyOf(ppseResp.size - 2)
                for ((aidHex, lbl) in extractPpseEntries(fciBody)) {
                    val sel = selectAid(iso, aidHex)
                    if (!isOk(sel) || sel == null) continue
                    if (aidHex.startsWith("A000000632") || aidHex.startsWith("A0000000038698")) {
                        return attachRf(parseTransitCard(iso, CardAppSpec(friendlyBankName(aidHex, lbl), "transit", aidHex), uidHex))
                    }
                    return attachRf(parseBankCard(iso, CardAppSpec(friendlyBankName(aidHex, lbl), "bank", aidHex), sel, uidHex))
                }
            }

            // 3. Fallback: try curated bank AID list directly
            for (spec in BANK_FALLBACK_APPS) {
                val r = selectAid(iso, spec.aidHex)
                if (isOk(r) && r != null) {
                    return attachRf(parseBankCard(iso, spec, r, uidHex))
                }
            }

            // 4. Fallback: classic regional PBOC 1001 / 3F00->1001 (Shanghai, regional bus cards)
            val r1001 = selectFileId(iso, 0x10, 0x01)
            if (isOk(r1001)) {
                return attachRf(parseTransitCard(iso, CardAppSpec("地方 PBOC 交通卡 (1001)", "transit", "1001"), uidHex))
            }
            val r3f00 = selectFileId(iso, 0x3F, 0x00)
            if (isOk(r3f00)) {
                val rSub = selectFileId(iso, 0x10, 0x01)
                if (isOk(rSub)) {
                    return attachRf(parseTransitCard(iso, CardAppSpec("上海 / 地区 PBOC 交通卡", "transit", "3F001001"), uidHex))
                }
            }

            fail("已连接 ISO-DEP 卡（UID $uidHex），但未匹配到标准交通卡或银行卡应用")
        } catch (_: TagLostException) {
            fail("读取中断：卡片移开过快，请贴紧保持 1 秒")
        } catch (e: Exception) {
            fail("读取卡片失败：${e.message ?: "请保持卡片贴合 1 秒"}")
        } finally {
            try { iso.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
        }
    }

    private fun parseTransitCard(iso: IsoDep, spec: CardAppSpec, uidHex: String): JSONObject {
        var balanceFen: Long? = null
        for (p2 in byteArrayOf(0x02, 0x01)) {
            val resp = transceiveSmart(iso, byteArrayOf(0x80.toByte(), 0x5C, 0x00, p2, 0x04))
            if (isOk(resp) && resp != null && resp.size >= 6) {
                val raw = ((resp[0].toLong() and 0xFF) shl 24) or
                    ((resp[1].toLong() and 0xFF) shl 16) or
                    ((resp[2].toLong() and 0xFF) shl 8) or
                    (resp[3].toLong() and 0xFF)
                balanceFen = raw.toInt().toLong()
                break
            }
        }

        var rawDigits = ""
        var expiryText = ""
        val f15 = transceiveSmart(iso, byteArrayOf(0x00, 0xB0.toByte(), 0x95.toByte(), 0x00, 0x00))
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
            val r = transceiveSmart(iso, byteArrayOf(0x00, 0xB2.toByte(), rec.toByte(), 0xC4.toByte(), 0x00))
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
            val timeStr = formatPbocTimestamp(dateHex, timeHex)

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
            put("balanceNote", if (balanceFen != null) "电子钱包脱机实时余额" else "未能读取脱机余额")
            put("logs", logsArr)
            put("message", "已读取「${spec.name}」")
        }
    }

    private fun readPbocBcdTagFen(iso: IsoDep, p1: Int, p2: Int, tagHex: String): Long? {
        val resp = transceiveSmart(iso, byteArrayOf(0x80.toByte(), 0xCA.toByte(), p1.toByte(), p2.toByte(), 0x00))
        if (!isOk(resp) || resp == null || resp.size <= 2) return null
        val body = resp.copyOf(resp.size - 2)
        val vals = findTlvValues(body, tagHex)
        val raw = vals.firstOrNull() ?: return null
        val hex = NdefCodec.bytesToHex(raw, "")
        return hex.toLongOrNull()
    }

    private fun parseBankCard(iso: IsoDep, spec: CardAppSpec, fciResp: ByteArray, uidHex: String): JSONObject {
        val fciBody = if (fciResp.size > 2) fciResp.copyOf(fciResp.size - 2) else ByteArray(0)

        // 1. Read PBOC Electronic Cash Currency (9F51), Balance (9F79), Limit (9F77), Single Tx Limit (9F78)
        var currencySym = "¥"
        val curResp = transceiveSmart(iso, byteArrayOf(0x80.toByte(), 0xCA.toByte(), 0x9F.toByte(), 0x51, 0x00))
        if (isOk(curResp) && curResp != null && curResp.size > 2) {
            val curBytes = findTlvValues(curResp.copyOf(curResp.size - 2), "9F51").firstOrNull()
            if (curBytes != null && curBytes.size == 2) {
                currencySym = currencySymbolOf(NdefCodec.bytesToHex(curBytes, ""))
            }
        }

        val ecFen = readPbocBcdTagFen(iso, 0x9F, 0x79, "9F79")
        val ecLimitFen = readPbocBcdTagFen(iso, 0x9F, 0x77, "9F77")
        val ecSingleFen = readPbocBcdTagFen(iso, 0x9F, 0x78, "9F78")

        // 2. Probe SFI 1..3 records 1..6 via smart transceive for PAN (5A or Track2 57) & Expiry (5F24)
        var rawPan = ""
        var expiry = ""
        outer@ for (sfi in 1..3) {
            val p2 = ((sfi shl 3) or 0x04).toByte()
            for (rec in 1..6) {
                val r = transceiveSmart(iso, byteArrayOf(0x00, 0xB2.toByte(), rec.toByte(), p2, 0x00))
                if (!isOk(r) || r == null || r.size <= 2) continue
                val body = r.copyOf(r.size - 2)
                if (rawPan.isEmpty()) {
                    val panBytes = findTlvValues(body, "5A").firstOrNull()
                    if (panBytes != null) {
                        val cand = NdefCodec.bytesToHex(panBytes, "").trimEnd('F')
                        if (cand.length in 12..19 && cand.all { it.isDigit() }) rawPan = cand
                    }
                }
                if (rawPan.isEmpty()) {
                    val t2 = findTlvValues(body, "57").firstOrNull()
                    if (t2 != null) {
                        val hex = NdefCodec.bytesToHex(t2, "")
                        val sep = hex.indexOf('D')
                        if (sep in 12..19) {
                            val cand = hex.substring(0, sep)
                            if (cand.all { it.isDigit() }) rawPan = cand
                            if (expiry.isEmpty() && sep + 5 <= hex.length) {
                                val yymm = hex.substring(sep + 1, sep + 5)
                                if (yymm.all { it.isDigit() }) expiry = "20${yymm.substring(0, 2)}-${yymm.substring(2, 4)}"
                            }
                        }
                    }
                }
                if (expiry.isEmpty()) {
                    val expBytes = findTlvValues(body, "5F24").firstOrNull()
                    if (expBytes != null && expBytes.size >= 2) {
                        val e = NdefCodec.bytesToHex(expBytes, "")
                        if (e.length >= 4 && e.take(4).all { it.isDigit() }) {
                            expiry = "20${e.substring(0, 2)}-${e.substring(2, 4)}"
                        }
                    }
                }
                if (rawPan.isNotEmpty() && expiry.isNotEmpty()) break@outer
            }
        }

        // 3. Read PBOC Offline / QuickPass Transaction Logs via FCI Tag 9F4D (Log Entry = [SFI, MaxRec])
        val logsArr = JSONArray()
        val logEntry = findTlvValues(fciBody, "9F4D").firstOrNull()
        val logSfi = if (logEntry != null && logEntry.size >= 2) (logEntry[0].toInt() and 0x1F) else 0
        val maxLogs = if (logEntry != null && logEntry.size >= 2) minOf(10, logEntry[1].toInt() and 0xFF) else 0
        if (logSfi in 1..30 && maxLogs > 0) {
            val p2 = ((logSfi shl 3) or 0x04).toByte()
            for (rec in 1..maxLogs) {
                val r = transceiveSmart(iso, byteArrayOf(0x00, 0xB2.toByte(), rec.toByte(), p2, 0x00))
                if (!isOk(r) || r == null || r.size < 20) break
                val hex = NdefCodec.bytesToHex(r.copyOf(r.size - 2), "")
                // Standard PBOC 45-byte log: [0..2]=YYMMDD, [3..5]=HHMMSS, [6..11]=Amount(6B BCD fen), [12..17]=OtherAmt, [18..19]=Country, [20..21]=Currency, [22..41]=Merchant, [42]=TxType
                if (hex.length >= 24) {
                    val date6 = hex.substring(0, 6)
                    val time6 = hex.substring(6, 12)
                    val amtFen = hex.substring(12, 24).toLongOrNull() ?: 0L
                    if (date6 == "000000" && amtFen == 0L) continue
                    val month = date6.substring(2, 4).toIntOrNull() ?: -1
                    val day = date6.substring(4, 6).toIntOrNull() ?: -1
                    val hour = time6.substring(0, 2).toIntOrNull() ?: -1
                    val minute = time6.substring(2, 4).toIntOrNull() ?: -1
                    if (!date6.all { it.isDigit() } || !time6.all { it.isDigit() } ||
                        month !in 1..12 || day !in 1..31 || hour !in 0..23 || minute !in 0..59
                    ) continue
                    val txType = if (r.size >= 45) (r[42].toInt() and 0xFF) else 0x00
                    val isTopUp = txType == 0x60 || txType == 0x62 || txType == 0x63
                    val timeStr = "20${date6.substring(0, 2)}-${date6.substring(2, 4)}-${date6.substring(4, 6)} " +
                        "${time6.substring(0, 2)}:${time6.substring(2, 4)}"
                    logsArr.put(JSONObject().apply {
                        put("type", if (isTopUp) "圈存/充值" else "闪付/消费")
                        put("isTopUp", isTopUp)
                        put("amount", (if (isTopUp) "+" else "-") + formatYuan(amtFen, currencySym))
                        put("time", timeStr)
                    })
                }
            }
        }

        val maskedNo = if (rawPan.isNotEmpty()) maskCardNo(rawPan) else "银行卡脱敏保护中"
        val fullNo = if (rawPan.isNotEmpty()) groupCardNo(rawPan) else "银行卡脱敏保护中"
        val expFull = expiry.ifEmpty { "—" }

        val hasActiveEc = ecFen != null && ecFen > 0L
        val limitText = ecLimitFen?.takeIf { it > 0L }?.let { formatYuan(it, currencySym) }
        val singleText = ecSingleFen?.takeIf { it > 0L }?.let { formatYuan(it, currencySym) }

        val balanceNote = when {
            hasActiveEc -> {
                val extras = mutableListOf<String>()
                if (limitText != null) extras.add("上限 $limitText")
                if (singleText != null) extras.add("单笔 $singleText")
                if (extras.isNotEmpty()) "芯片电子现金余额（${extras.joinToString(" · ")}）" else "芯片电子现金余额"
            }
            ecFen != null && limitText != null -> {
                "脱机电子现金 ${formatYuan(0L, currencySym)}（未圈存，上限 $limitText）· 主账户余额仅存银行端，NFC 无法离线读取"
            }
            else -> {
                "未开通脱机电子现金 · 主账户余额仅存银行端，NFC 无法离线读取"
            }
        }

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
            put("hasOfflineBalance", hasActiveEc)
            put("balance", if (ecFen != null && ecFen > 0L) formatYuan(ecFen, currencySym) else "")
            put("balanceNote", balanceNote)
            put("logs", logsArr)
            put("message", "已识别「${spec.name}」")
        }
    }

    private fun fail(msg: String): JSONObject = JSONObject().apply {
        put("ok", false)
        put("message", msg)
    }
}