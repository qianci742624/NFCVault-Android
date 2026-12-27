package com.nfcvault.app

import android.nfc.Tag
import android.nfc.tech.IsoDep
import android.nfc.tech.NfcB
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.nio.charset.Charset
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Pure native offline identity document reader (zero network, zero third-party NFC SDK):
 * 1. ICAO 9303 eMRTD (e-Passport / HK-Macau-Taiwan travel permits / eID) via BAC 3DES Secure Messaging;
 * 2. China 2nd-gen Resident ID (ISO 14443 Type B): chip health & 8-byte physical DN/PUPI inspection;
 * 3. China 3rd-gen Social Security Card (ISO-DEP public EF05/EF06).
 */
object IdentityCardReader {

    private val EMRTD_AID = byteArrayOf(
        0xA0.toByte(), 0x00, 0x00, 0x02, 0x47, 0x10, 0x01
    )

    // China 3rd-gen Social Security Card AID: 7378312E73682EC9E7BBE1B1A3D5CF
    private val SSC_AID = byteArrayOf(
        0x73, 0x78, 0x31, 0x2E, 0x73, 0x68, 0x2E,
        0xC9.toByte(), 0xE7.toByte(), 0xBB.toByte(),
        0xE1.toByte(), 0xB1.toByte(), 0xA3.toByte(),
        0xD5.toByte(), 0xCF.toByte()
    )

    data class MrzKey(
        val docNumber: String,
        val birthDate: String,
        val expiryDate: String,
        val format: String
    )

    fun computeCheckDigit(input: String): Int {
        val weights = intArrayOf(7, 3, 1)
        var sum = 0
        for (i in input.indices) {
            val ch = input[i].uppercaseChar()
            val v = when {
                ch in '0'..'9' -> ch - '0'
                ch in 'A'..'Z' -> ch - 'A' + 10
                else -> 0
            }
            sum += v * weights[i % 3]
        }
        return sum % 10
    }

    private fun fixDigits(s: String): String {
        val sb = StringBuilder(s.length)
        for (ch in s.uppercase()) {
            sb.append(
                when (ch) {
                    'O', 'Q', 'D' -> '0'
                    'I', 'L' -> '1'
                    'Z' -> '2'
                    'S' -> '5'
                    'B' -> '8'
                    else -> ch
                }
            )
        }
        return sb.toString()
    }

    private fun normalizeMrzLine(raw: String): String {
        val sb = StringBuilder(raw.length)
        for (ch in raw.uppercase()) {
            when {
                ch in 'A'..'Z' || ch in '0'..'9' || ch == '<' -> sb.append(ch)
                ch == '«' || ch == '‹' || ch == '(' || ch == '[' -> sb.append('<')
            }
        }
        return sb.toString()
    }

    /**
     * Extracts and check-digit verifies (docNumber, birthDate, expiryDate) from raw OCR lines.
     * Supports TD3 (2x44 passports), TD1 (3x30 card permits/eIDs), and TD2 (2x36).
     */
    fun parseMrzFromOcrText(rawText: String): MrzKey? {
        val lines = rawText.lineSequence()
            .map { normalizeMrzLine(it) }
            .filter { it.length >= 26 }
            .toList()
        if (lines.isEmpty()) return null

        // 1. Try TD3 line 2 (44 chars: doc(0..8) chk(9) nat(10..12) dob(13..18) chk(19) sex(20) exp(21..26) chk(27))
        for (line in lines) {
            if (line.length in 42..46) {
                val cand = line.take(44).padEnd(44, '<')
                val docRaw = cand.substring(0, 9)
                val docChk = fixDigits(cand.substring(9, 10)).firstOrNull()?.digitToIntOrNull()
                val dob = fixDigits(cand.substring(13, 19))
                val dobChk = fixDigits(cand.substring(19, 20)).firstOrNull()?.digitToIntOrNull()
                val exp = fixDigits(cand.substring(21, 27))
                val expChk = fixDigits(cand.substring(27, 28)).firstOrNull()?.digitToIntOrNull()
                if (docChk != null && dobChk != null && expChk != null &&
                    dob.all { it.isDigit() } && exp.all { it.isDigit() } &&
                    computeCheckDigit(docRaw) == docChk &&
                    computeCheckDigit(dob) == dobChk &&
                    computeCheckDigit(exp) == expChk
                ) {
                    val cleanDoc = docRaw.replace("<", "").trim()
                    if (cleanDoc.length >= 5) {
                        return MrzKey(cleanDoc, dob, exp, "TD3")
                    }
                }
            }
        }

        // 2. Try TD1 (3x30 card-style travel permits / eIDs):
        // Line 1: type(0..1) issuer(2..4) doc(5..13) chk(14) ...
        // Line 2: dob(0..5) chk(6) sex(7) exp(8..13) chk(14) ...
        for (i in 0 until lines.size - 1) {
            val l1 = lines[i]
            val l2 = lines[i + 1]
            if (l1.length in 28..32 && l2.length in 28..32) {
                val c1 = l1.take(30).padEnd(30, '<')
                val c2 = l2.take(30).padEnd(30, '<')
                val docRaw = c1.substring(5, 14)
                val docChk = fixDigits(c1.substring(14, 15)).firstOrNull()?.digitToIntOrNull()
                val dob = fixDigits(c2.substring(0, 6))
                val dobChk = fixDigits(c2.substring(6, 7)).firstOrNull()?.digitToIntOrNull()
                val exp = fixDigits(c2.substring(8, 14))
                val expChk = fixDigits(c2.substring(14, 15)).firstOrNull()?.digitToIntOrNull()
                if (docChk != null && dobChk != null && expChk != null &&
                    dob.all { it.isDigit() } && exp.all { it.isDigit() } &&
                    computeCheckDigit(docRaw) == docChk &&
                    computeCheckDigit(dob) == dobChk &&
                    computeCheckDigit(exp) == expChk
                ) {
                    val cleanDoc = docRaw.replace("<", "").trim()
                    if (cleanDoc.length >= 5) {
                        return MrzKey(cleanDoc, dob, exp, "TD1")
                    }
                }
            }
        }

        // 3. Try TD2 line 2 (36 chars: doc(0..8) chk(9) nat(10..12) dob(13..18) chk(19) sex(20) exp(21..26) chk(27))
        for (line in lines) {
            if (line.length in 34..38) {
                val cand = line.take(36).padEnd(36, '<')
                val docRaw = cand.substring(0, 9)
                val docChk = fixDigits(cand.substring(9, 10)).firstOrNull()?.digitToIntOrNull()
                val dob = fixDigits(cand.substring(13, 19))
                val dobChk = fixDigits(cand.substring(19, 20)).firstOrNull()?.digitToIntOrNull()
                val exp = fixDigits(cand.substring(21, 27))
                val expChk = fixDigits(cand.substring(27, 28)).firstOrNull()?.digitToIntOrNull()
                if (docChk != null && dobChk != null && expChk != null &&
                    dob.all { it.isDigit() } && exp.all { it.isDigit() } &&
                    computeCheckDigit(docRaw) == docChk &&
                    computeCheckDigit(dob) == dobChk &&
                    computeCheckDigit(exp) == expChk
                ) {
                    val cleanDoc = docRaw.replace("<", "").trim()
                    if (cleanDoc.length >= 5) {
                        return MrzKey(cleanDoc, dob, exp, "TD2")
                    }
                }
            }
        }
        return null
    }

    fun readIdentityCard(
        tag: Tag,
        docNumber: String,
        birthDate: String,
        expiryDate: String
    ): JSONObject {
        val techs = tag.techList.map { it.substringAfterLast('.') }
        val uidHex = NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":")

        // 1. China 2nd-gen Resident ID (NfcB without IsoDep)
        val nfcB = NfcB.get(tag)
        val isoDep = IsoDep.get(tag)
        if (nfcB != null && isoDep == null) {
            return readChinaResidentId(nfcB, uidHex, techs)
        }

        // 2. ISO-DEP: Try ICAO 9303 eMRTD first, then 3rd-gen Social Security Card
        if (isoDep != null) {
            try {
                isoDep.connect()
                isoDep.timeout = 4500

                // 2a. Try SELECT eMRTD AID (A0000002471001)
                val selEmrtd = transceivePlain(isoDep, buildSelectAid(EMRTD_AID))
                if (isSwOk(selEmrtd)) {
                    val cleanDoc = docNumber.trim().uppercase().replace(Regex("[^A-Z0-9<]"), "")
                    val cleanDob = birthDate.trim().replace(Regex("[^0-9]"), "")
                    val cleanExp = expiryDate.trim().replace(Regex("[^0-9]"), "")
                    if (cleanDoc.isEmpty() || cleanDob.length != 6 || cleanExp.length != 6) {
                        return JSONObject().apply {
                            put("ok", false)
                            put("needsMrz", true)
                            put("uid", uidHex)
                            put("message", "检测到电子护照/通行证芯片！请先点击「扫 MRZ」或填写证件号、生日(YYMMDD)和有效期(YYMMDD)后再贴卡。")
                        }
                    }
                    return readEmrtdWithBac(isoDep, uidHex, cleanDoc, cleanDob, cleanExp)
                }

                // 2b. Try 3rd-gen China Social Security Card
                val selSsc = transceivePlain(isoDep, buildSelectAid(SSC_AID))
                if (isSwOk(selSsc)) {
                    return readSocialSecurityCard(isoDep, uidHex)
                }

                // 2c. If tag also has NfcB, fallback to Type B chip inspection
                if (nfcB != null) {
                    try { isoDep.close() } catch (_: Exception) {}
                    return readChinaResidentId(nfcB, uidHex, techs)
                }

                return fail("未识别到电子护照、二代身份证或三代社保卡应用（若为交通/银行卡请使用上方余额查询）")
            } catch (e: Exception) {
                return fail("读取证件中断：${e.message ?: "请保持贴紧手机背面 1–2 秒"}")
            } finally {
                try { isoDep.close() } catch (_: Exception) {}
            }
        }

        return fail("该卡片不是电子证件（检测协议：${techs.joinToString(" · ")}）")
    }

    private fun readChinaResidentId(nfcB: NfcB, uidHex: String, techs: List<String>): JSONObject {
        val appDataHex = NdefCodec.bytesToHex(nfcB.applicationData ?: ByteArray(0), " ")
        val protoHex = NdefCodec.bytesToHex(nfcB.protocolInfo ?: ByteArray(0), " ")
        var dnHex = ""
        try {
            nfcB.connect()
            // NfcB has no timeout property (unlike IsoDep/NfcA)
            // Standard China Resident ID physical DN query: 00 36 00 00 08
            val resp = try {
                nfcB.transceive(byteArrayOf(0x00, 0x36, 0x00, 0x00, 0x08))
            } catch (_: Exception) {
                null
            }
            if (resp != null && resp.size >= 10 &&
                (resp[resp.size - 2].toInt() and 0xFF) == 0x90 &&
                (resp[resp.size - 1].toInt() and 0xFF) == 0x00
            ) {
                dnHex = NdefCodec.bytesToHex(resp.copyOfRange(0, resp.size - 2), ":")
            }
        } catch (_: Exception) {
        } finally {
            try { nfcB.close() } catch (_: Exception) {}
        }

        val displayId = dnHex.ifBlank { uidHex }
        val maskedId = maskMiddle(displayId)
        val fields = JSONArray().apply {
            put(kv("证件类型", "中国二代居民身份证（ISO 14443-B）"))
            put(kv("芯片状态", "射频正常 · 响应完好"))
            if (dnHex.isNotEmpty()) {
                put(kv("物理芯片号 (DN)", maskedId, dnHex, sensitive = true))
            }
            put(kv("Type B PUPI", maskMiddle(uidHex), uidHex, sensitive = true))
            if (appDataHex.isNotEmpty()) put(kv("应用数据", appDataHex))
            if (protoHex.isNotEmpty()) put(kv("协议参数", protoHex))
            put(kv("协议栈", techs.joinToString(" · ")))
        }

        return JSONObject().apply {
            put("ok", true)
            put("docKind", "cn_id")
            put("title", "中国二代居民身份证")
            put("subtitle", if (dnHex.isNotEmpty()) "芯片正常 · 已读取 8 字节物理芯片号" else "芯片射频正常（Type B）")
            put("primaryMasked", maskedId)
            put("primaryFull", displayId)
            put("note", "二代身份证姓名与照片受公安部专有 SAM 加密保护，纯离线模式仅检测芯片状态与门禁用物理芯片号，绝不联网上传。")
            put("fields", fields)
            put("message", "身份证芯片检测正常")
        }
    }

    private fun readSocialSecurityCard(isoDep: IsoDep, uidHex: String): JSONObject {
        val ef05 = readBinaryOrRecord(isoDep, byteArrayOf(0xEF.toByte(), 0x05))
        val ef06 = readBinaryOrRecord(isoDep, byteArrayOf(0xEF.toByte(), 0x06))

        val gbk = try { Charset.forName("GBK") } catch (_: Exception) { StandardCharsets.UTF_8 }
        val map05 = parseSimpleTlv(ef05)
        val map06 = parseSimpleTlv(ef06)

        val cardNo = map05[0x07]?.let { String(it, StandardCharsets.US_ASCII).trim() }.orEmpty()
        val issueDate = map05[0x05]?.let { bcdToDate(it) }.orEmpty()
        val expDate = map05[0x06]?.let { bcdToDate(it) }.orEmpty()
        val regionHex = map05[0x01]?.let { NdefCodec.bytesToHex(it, "") }.orEmpty()
        val holderId = map06[0x08]?.let { String(it, StandardCharsets.US_ASCII).trim() }.orEmpty()
        val holderName = map06[0x09]?.let { String(it, gbk).trim() }.orEmpty()

        val primary = cardNo.ifBlank { holderId.ifBlank { uidHex } }
        val fields = JSONArray().apply {
            put(kv("证件类型", "第三代社会保障卡（ISO-DEP）"))
            if (holderName.isNotEmpty()) put(kv("持卡人", maskName(holderName), holderName, sensitive = true))
            if (cardNo.isNotEmpty()) put(kv("社保卡号", maskMiddle(cardNo), cardNo, sensitive = true))
            if (holderId.isNotEmpty()) put(kv("社会保障号", maskMiddle(holderId), holderId, sensitive = true))
            if (issueDate.isNotEmpty()) put(kv("发卡日期", issueDate))
            if (expDate.isNotEmpty()) put(kv("有效期至", expDate))
            if (regionHex.isNotEmpty()) put(kv("发卡机构识别", regionHex.take(12)))
            put(kv("芯片 UID", maskMiddle(uidHex), uidHex, sensitive = true))
        }

        return JSONObject().apply {
            put("ok", true)
            put("docKind", "ssc")
            put("title", "第三代社会保障卡")
            put("subtitle", if (holderName.isNotEmpty()) "公开卡面信息已离线读取" else "已识别社保应用 (ISO-DEP)")
            put("primaryMasked", maskMiddle(primary))
            put("primaryFull", primary)
            put("note", "仅读取社保卡公开人社基础文件（EF05/EF06），纯离线解析，不保存任何个人隐私。")
            put("fields", fields)
            put("message", "已离线读取第三代社保卡")
        }
    }

    private fun readEmrtdWithBac(
        isoDep: IsoDep,
        uidHex: String,
        docNumber: String,
        birthDate: String,
        expiryDate: String
    ): JSONObject {
        // 1. Derive BAC static keys K_enc & K_mac
        val paddedDoc = if (docNumber.length < 9) docNumber.padEnd(9, '<') else docNumber
        val docChk = computeCheckDigit(paddedDoc)
        val dobChk = computeCheckDigit(birthDate)
        val expChk = computeCheckDigit(expiryDate)
        val mrzInfo = "$paddedDoc$docChk$birthDate$dobChk$expiryDate$expChk"

        val sha1 = MessageDigest.getInstance("SHA-1").digest(mrzInfo.toByteArray(StandardCharsets.US_ASCII))
        val kSeed = sha1.copyOfRange(0, 16)
        val kEnc = derive3DesKey(kSeed, 1)
        val kMac = derive3DesKey(kSeed, 2)

        // 2. GET CHALLENGE (8 bytes RND.IC)
        val chResp = transceivePlain(isoDep, byteArrayOf(0x00, 0x84.toByte(), 0x00, 0x00, 0x08))
        if (!isSwOk(chResp) || chResp.size < 10) {
            return fail("芯片拒绝 BAC 握手（可能仅支持新版 PACE 协议或未对齐天线）")
        }
        val rndIc = chResp.copyOfRange(0, 8)

        // 3. EXTERNAL AUTHENTICATE
        val rng = SecureRandom()
        val rndIfd = ByteArray(8).also { rng.nextBytes(it) }
        val kIfd = ByteArray(16).also { rng.nextBytes(it) }
        val s = rndIfd + rndIc + kIfd
        val eIfd = des3CbcEncrypt(kEnc, s)
        val mIfd = retailMac(kMac, pad80(eIfd))
        val cmdData = eIfd + mIfd

        val extAuth = ByteArray(5 + cmdData.size + 1)
        extAuth[0] = 0x00
        extAuth[1] = 0x82.toByte()
        extAuth[2] = 0x00
        extAuth[3] = 0x00
        extAuth[4] = cmdData.size.toByte()
        System.arraycopy(cmdData, 0, extAuth, 5, cmdData.size)
        extAuth[extAuth.size - 1] = 0x28

        val authResp = transceivePlain(isoDep, extAuth)
        if (!isSwOk(authResp) || authResp.size < 42) {
            return fail("BAC 密钥校验失败！请核对证件号、出生日期与有效期是否正确。")
        }

        val eIc = authResp.copyOfRange(0, 32)
        val mIc = authResp.copyOfRange(32, 40)
        val expectedMic = retailMac(kMac, pad80(eIc))
        if (!mIc.contentEquals(expectedMic)) {
            return fail("证件芯片 MAC 校验失败，请保持贴紧重试")
        }

        val r = des3CbcDecrypt(kEnc, eIc)
        val rRndIc = r.copyOfRange(0, 8)
        val rRndIfd = r.copyOfRange(8, 16)
        val kIc = r.copyOfRange(16, 32)
        if (!rRndIc.contentEquals(rndIc) || !rRndIfd.contentEquals(rndIfd)) {
            return fail("证件芯片随机数核验失败")
        }

        // 4. Derive session keys & initial SSC
        val kSessionSeed = ByteArray(16) { i -> (kIfd[i].toInt() xor kIc[i].toInt()).toByte() }
        val ksEnc = derive3DesKey(kSessionSeed, 1)
        val ksMac = derive3DesKey(kSessionSeed, 2)
        val ssc = rndIc.copyOfRange(4, 8) + rndIfd.copyOfRange(4, 8)
        val sm = SecureMessagingChannel(isoDep, ksEnc, ksMac, ssc)

        // 5. Read EF.COM (011E) & EF.DG1 (0101)
        val comBytes = try { sm.readElementaryFile(0x01, 0x1E, maxLen = 512) } catch (_: Exception) { ByteArray(0) }
        val dg1Bytes = sm.readElementaryFile(0x01, 0x01, maxLen = 512)
        if (dg1Bytes.isEmpty()) {
            return fail("BAC 解锁成功，但读取 EF.DG1 机读区数据失败")
        }

        val mrzRaw = extractDg1MrzString(dg1Bytes)
        val dgList = parseEfComDgList(comBytes)
        val parsed = parseDg1MrzFields(mrzRaw, docNumber, birthDate, expiryDate)

        // 6. Optional best-effort JPEG preview extraction from EF.DG2 (0102) — bounded to 28KB, skips JP2 safely
        var photoDataUrl = ""
        try {
            val dg2Head = sm.readElementaryFile(0x01, 0x02, maxLen = 28 * 1024)
            val jpg = extractEmbeddedJpeg(dg2Head)
            if (jpg != null && jpg.size in 1024..(26 * 1024)) {
                photoDataUrl = "data:image/jpeg;base64," + Base64.encodeToString(jpg, Base64.NO_WRAP)
            }
        } catch (_: Exception) {
        }

        val fullName = parsed.optString("fullName", "—")
        val docNo = parsed.optString("docNumber", docNumber)
        val fields = JSONArray().apply {
            put(kv("证件类型", parsed.optString("docTypeLabel", "ICAO 9303 电子证件")))
            put(kv("姓名", maskName(fullName), fullName, sensitive = true))
            put(kv("证件号码", maskMiddle(docNo), docNo, sensitive = true))
            put(kv("签发国 / 地区", parsed.optString("issuingState", "—")))
            put(kv("国籍", parsed.optString("nationality", "—")))
            put(kv("性别", parsed.optString("sexLabel", "—")))
            put(kv("出生日期", parsed.optString("birthDateFormatted", birthDate)))
            put(kv("有效期至", parsed.optString("expiryDateFormatted", expiryDate)))
            if (dgList.isNotEmpty()) put(kv("芯片数据组", dgList.joinToString(", ")))
            put(kv("安全通道", "ICAO 9303 BAC · 3DES SM"))
            put(kv("芯片 UID", maskMiddle(uidHex), uidHex, sensitive = true))
        }

        return JSONObject().apply {
            put("ok", true)
            put("docKind", "emrtd")
            put("title", parsed.optString("docTypeLabel", "电子护照 / 通行证"))
            put("subtitle", "${parsed.optString("issuingState", "")} · BAC 离线解密成功".trim(' ', '·'))
            put("primaryMasked", maskMiddle(docNo))
            put("primaryFull", docNo)
            if (photoDataUrl.isNotEmpty()) put("photoDataUrl", photoDataUrl)
            put("note", "已通过本地 BAC 加密握手离线读取 EF.DG1 信息，数据仅在当前屏幕展示，退出页面即销毁。")
            put("fields", fields)
            put("message", "电子证件离线读取成功")
        }
    }

    private class SecureMessagingChannel(
        private val isoDep: IsoDep,
        private val ksEnc: ByteArray,
        private val ksMac: ByteArray,
        private val ssc: ByteArray
    ) {
        private fun incSsc() {
            for (i in ssc.size - 1 downTo 0) {
                val next = (ssc[i].toInt() and 0xFF) + 1
                ssc[i] = (next and 0xFF).toByte()
                if (next <= 0xFF) break
            }
        }

        fun transceiveSm(cla: Int, ins: Int, p1: Int, p2: Int, data: ByteArray?, le: Int?): ByteArray {
            incSsc()
            val smCla = (cla or 0x0C) and 0xFF
            val cmdHeader = pad80(byteArrayOf(smCla.toByte(), ins.toByte(), p1.toByte(), p2.toByte()))
            val macInput = ByteArrayOutputStream()
            macInput.write(ssc)
            macInput.write(cmdHeader)

            val doStream = ByteArrayOutputStream()
            if (data != null && data.isNotEmpty()) {
                val enc = des3CbcEncrypt(ksEnc, pad80(data))
                val do87 = buildTlv(0x87, byteArrayOf(0x01) + enc)
                doStream.write(do87)
                macInput.write(do87)
            }
            if (le != null) {
                val leByte = (if (le >= 256) 0x00 else le).toByte()
                val do97 = buildTlv(0x97, byteArrayOf(leByte))
                doStream.write(do97)
                macInput.write(do97)
            }

            val mac = retailMac(ksMac, pad80(macInput.toByteArray()))
            val do8E = buildTlv(0x8E, mac)
            doStream.write(do8E)

            val payload = doStream.toByteArray()
            val apdu = ByteArrayOutputStream()
            apdu.write(smCla)
            apdu.write(ins)
            apdu.write(p1)
            apdu.write(p2)
            apdu.write(payload.size and 0xFF)
            apdu.write(payload)
            apdu.write(0x00)

            val resp = isoDep.transceive(apdu.toByteArray())
            incSsc()
            if (resp.size < 2) return ByteArray(0)
            val body = resp.copyOfRange(0, resp.size - 2)
            val parsed = parseSmResponse(body)
            return parsed
        }

        private fun parseSmResponse(body: ByteArray): ByteArray {
            var pos = 0
            var do87Data: ByteArray? = null
            var sw99: ByteArray? = null
            while (pos < body.size) {
                val tag = body[pos++].toInt() and 0xFF
                val (len, nextPos) = readAsn1Length(body, pos)
                pos = nextPos
                if (len < 0 || pos + len > body.size) break
                val value = body.copyOfRange(pos, pos + len)
                pos += len
                when (tag) {
                    0x87 -> if (value.size > 1) do87Data = value.copyOfRange(1, value.size)
                    0x99 -> sw99 = value
                }
            }
            val plain = if (do87Data != null && do87Data.size % 8 == 0) {
                unpad80(des3CbcDecrypt(ksEnc, do87Data))
            } else {
                ByteArray(0)
            }
            val sw = sw99 ?: byteArrayOf(0x90.toByte(), 0x00)
            return plain + sw
        }

        fun readElementaryFile(fidHi: Int, fidLo: Int, maxLen: Int): ByteArray {
            val sel = transceiveSm(0x00, 0xA4, 0x02, 0x0C, byteArrayOf(fidHi.toByte(), fidLo.toByte()), null)
            if (!isSwOk(sel)) return ByteArray(0)

            val head = transceiveSm(0x00, 0xB0, 0x00, 0x00, null, 8)
            if (!isSwOk(head) || head.size < 4) return ByteArray(0)
            val headData = head.copyOfRange(0, head.size - 2)

            // Parse outer ASN.1 tag + length to determine total file size
            var off = 1
            if ((headData[0].toInt() and 0x1F) == 0x1F && off < headData.size) off += 1
            val (contentLen, bodyStart) = readAsn1Length(headData, off)
            val totalLen = if (contentLen > 0) minOf(bodyStart + contentLen, maxLen) else minOf(256, maxLen)

            val out = ByteArrayOutputStream()
            out.write(headData)
            var cursor = headData.size
            while (cursor < totalLen) {
                val chunk = minOf(0xDF, totalLen - cursor)
                val p1 = (cursor shr 8) and 0x7F
                val p2 = cursor and 0xFF
                val r = transceiveSm(0x00, 0xB0, p1, p2, null, chunk)
                if (r.size <= 2) break
                val d = r.copyOfRange(0, r.size - 2)
                if (d.isEmpty()) break
                out.write(d)
                cursor += d.size
                if (!isSwOk(r)) break
            }
            return out.toByteArray()
        }
    }

    private fun extractDg1MrzString(dg1: ByteArray): String {
        // Locate tag 0x5F 0x1F inside DG1 (0x61 ...)
        for (i in 0 until dg1.size - 3) {
            if ((dg1[i].toInt() and 0xFF) == 0x5F && (dg1[i + 1].toInt() and 0xFF) == 0x1F) {
                val (len, start) = readAsn1Length(dg1, i + 2)
                if (len > 0 && start + len <= dg1.size) {
                    return String(dg1, start, len, StandardCharsets.US_ASCII)
                }
            }
        }
        return String(dg1, StandardCharsets.US_ASCII).replace(Regex("[^A-Z0-9<]"), "")
    }

    private fun parseEfComDgList(com: ByteArray): List<String> {
        val out = mutableListOf<String>()
        for (i in 0 until com.size - 2) {
            if ((com[i].toInt() and 0xFF) == 0x5C) {
                val len = com[i + 1].toInt() and 0xFF
                if (i + 2 + len <= com.size) {
                    for (k in 0 until len) {
                        val tag = com[i + 2 + k].toInt() and 0xFF
                        val name = when (tag) {
                            0x61 -> "DG1(机读区)"
                            0x75 -> "DG2(人像)"
                            0x6B -> "DG11(补充信息)"
                            0x6C -> "DG12(签发详情)"
                            0x6E -> "DG14(安全协议)"
                            0x6F -> "DG15(主动认证)"
                            else -> null
                        }
                        if (name != null) out.add(name)
                    }
                    break
                }
            }
        }
        return out
    }

    private fun parseDg1MrzFields(
        mrz: String,
        fallbackDoc: String,
        fallbackDob: String,
        fallbackExp: String
    ): JSONObject {
        val clean = mrz.replace("\r", "").replace("\n", "")
        var docCode = ""
        var issuing = ""
        var namesRaw = ""
        var docNo = fallbackDoc
        var nat = ""
        var dob = fallbackDob
        var sex = ""
        var exp = fallbackExp

        if (clean.length >= 88) {
            // TD3 (2x44 Passport)
            val l1 = clean.substring(0, 44)
            val l2 = clean.substring(44, 88)
            docCode = l1.substring(0, 2).replace("<", "")
            issuing = l1.substring(2, 5).replace("<", "")
            namesRaw = l1.substring(5)
            docNo = l2.substring(0, 9).replace("<", "")
            nat = l2.substring(10, 13).replace("<", "")
            dob = l2.substring(13, 19)
            sex = l2.substring(20, 21)
            exp = l2.substring(21, 27)
        } else if (clean.length >= 90) {
            // TD1 (3x30 Card Travel Permit / eID)
            val l1 = clean.substring(0, 30)
            val l2 = clean.substring(30, 60)
            val l3 = clean.substring(60, 90)
            docCode = l1.substring(0, 2).replace("<", "")
            issuing = l1.substring(2, 5).replace("<", "")
            docNo = l1.substring(5, 14).replace("<", "")
            dob = l2.substring(0, 6)
            sex = l2.substring(7, 8)
            exp = l2.substring(8, 14)
            nat = l2.substring(15, 18).replace("<", "")
            namesRaw = l3
        } else if (clean.length >= 72) {
            // TD2 (2x36)
            val l1 = clean.substring(0, 36)
            val l2 = clean.substring(36, 72)
            docCode = l1.substring(0, 2).replace("<", "")
            issuing = l1.substring(2, 5).replace("<", "")
            namesRaw = l1.substring(5)
            docNo = l2.substring(0, 9).replace("<", "")
            nat = l2.substring(10, 13).replace("<", "")
            dob = l2.substring(13, 19)
            sex = l2.substring(20, 21)
            exp = l2.substring(21, 27)
        }

        val nameParts = namesRaw.split("<<", limit = 2)
        val surname = nameParts.getOrNull(0)?.replace("<", " ")?.trim().orEmpty()
        val given = nameParts.getOrNull(1)?.replace("<", " ")?.replace(Regex("\\s+"), " ")?.trim().orEmpty()
        val fullName = listOf(surname, given).filter { it.isNotEmpty() }.joinToString(" ")

        val docTypeLabel = when {
            docCode.startsWith("P") -> "电子护照 ($docCode)"
            docCode.startsWith("C") -> "卡式电子通行证 ($docCode)"
            docCode.startsWith("I") -> "电子身份证件 ($docCode)"
            else -> "ICAO 9303 电子证件"
        }
        val sexLabel = when (sex) {
            "M" -> "男 (M)"
            "F" -> "女 (F)"
            else -> "未注明"
        }

        return JSONObject().apply {
            put("docTypeLabel", docTypeLabel)
            put("issuingState", issuing.ifEmpty { "—" })
            put("nationality", nat.ifEmpty { issuing.ifEmpty { "—" } })
            put("fullName", fullName.ifEmpty { "—" })
            put("docNumber", docNo)
            put("sexLabel", sexLabel)
            put("birthDateFormatted", formatMrzDate(dob, isExpiry = false))
            put("expiryDateFormatted", formatMrzDate(exp, isExpiry = true))
        }
    }

    private fun extractEmbeddedJpeg(bytes: ByteArray): ByteArray? {
        var start = -1
        for (i in 0 until bytes.size - 3) {
            if ((bytes[i].toInt() and 0xFF) == 0xFF &&
                (bytes[i + 1].toInt() and 0xFF) == 0xD8 &&
                (bytes[i + 2].toInt() and 0xFF) == 0xFF
            ) {
                start = i
                break
            }
        }
        if (start < 0) return null
        var end = -1
        for (i in bytes.size - 2 downTo start + 3) {
            if ((bytes[i].toInt() and 0xFF) == 0xFF && (bytes[i + 1].toInt() and 0xFF) == 0xD9) {
                end = i + 2
                break
            }
        }
        return if (end > start + 256) bytes.copyOfRange(start, end) else null
    }

    private fun formatMrzDate(yymmdd: String, isExpiry: Boolean): String {
        if (yymmdd.length != 6 || !yymmdd.all { it.isDigit() }) return yymmdd
        val yy = yymmdd.substring(0, 2).toInt()
        val mm = yymmdd.substring(2, 4)
        val dd = yymmdd.substring(4, 6)
        val year = if (isExpiry) {
            if (yy >= 80) 1900 + yy else 2000 + yy
        } else {
            if (yy <= 30) 2000 + yy else 1900 + yy
        }
        return "$year-$mm-$dd"
    }

    private fun readBinaryOrRecord(isoDep: IsoDep, fid: ByteArray): ByteArray {
        val sel = transceivePlain(isoDep, byteArrayOf(0x00, 0xA4.toByte(), 0x00, 0x00, 0x02, fid[0], fid[1]))
        if (!isSwOk(sel)) return ByteArray(0)
        val out = ByteArrayOutputStream()
        for (rec in 1..12) {
            val r = transceivePlain(isoDep, byteArrayOf(0x00, 0xB2.toByte(), rec.toByte(), 0x04, 0x00))
            if (!isSwOk(r) || r.size <= 2) break
            out.write(r, 0, r.size - 2)
        }
        if (out.size() > 0) return out.toByteArray()
        val bin = transceivePlain(isoDep, byteArrayOf(0x00, 0xB0.toByte(), 0x00, 0x00, 0x00))
        return if (isSwOk(bin) && bin.size > 2) bin.copyOfRange(0, bin.size - 2) else ByteArray(0)
    }

    private fun parseSimpleTlv(data: ByteArray): Map<Int, ByteArray> {
        val out = LinkedHashMap<Int, ByteArray>()
        var i = 0
        while (i + 2 <= data.size) {
            val tag = data[i++].toInt() and 0xFF
            if (tag == 0x00 || tag == 0xFF) continue
            val len = data[i++].toInt() and 0xFF
            if (i + len > data.size) break
            out[tag] = data.copyOfRange(i, i + len)
            i += len
        }
        return out
    }

    private fun bcdToDate(bytes: ByteArray): String {
        val hex = NdefCodec.bytesToHex(bytes, "")
        return if (hex.length == 8 && hex.all { it.isDigit() }) {
            "${hex.substring(0, 4)}-${hex.substring(4, 6)}-${hex.substring(6, 8)}"
        } else hex
    }

    private fun buildSelectAid(aid: ByteArray): ByteArray {
        val out = ByteArray(5 + aid.size + 1)
        out[0] = 0x00
        out[1] = 0xA4.toByte()
        out[2] = 0x04
        out[3] = 0x0C
        out[4] = aid.size.toByte()
        System.arraycopy(aid, 0, out, 5, aid.size)
        out[out.size - 1] = 0x00
        return out
    }

    private fun transceivePlain(isoDep: IsoDep, apdu: ByteArray): ByteArray {
        var resp = isoDep.transceive(apdu)
        if (resp.size == 2 && (resp[0].toInt() and 0xFF) == 0x6C) {
            val retry = apdu.copyOf()
            retry[retry.size - 1] = resp[1]
            resp = isoDep.transceive(retry)
        }
        if (resp.size >= 2 && (resp[resp.size - 2].toInt() and 0xFF) == 0x61) {
            val out = ByteArrayOutputStream()
            out.write(resp, 0, resp.size - 2)
            var rem = resp[resp.size - 1]
            for (hop in 0 until 8) {
                val r = isoDep.transceive(byteArrayOf(0x00, 0xC0.toByte(), 0x00, 0x00, rem))
                if (r.size < 2) break
                out.write(r, 0, r.size - 2)
                val sw1 = r[r.size - 2].toInt() and 0xFF
                if (sw1 == 0x61) {
                    rem = r[r.size - 1]
                } else {
                    out.write(r, r.size - 2, 2)
                    return out.toByteArray()
                }
            }
        }
        return resp
    }

    private fun isSwOk(resp: ByteArray): Boolean =
        resp.size >= 2 &&
            (resp[resp.size - 2].toInt() and 0xFF) == 0x90 &&
            (resp[resp.size - 1].toInt() and 0xFF) == 0x00

    private fun derive3DesKey(seed16: ByteArray, counter: Int): ByteArray {
        val d = seed16 + byteArrayOf(0x00, 0x00, 0x00, counter.toByte())
        val h = MessageDigest.getInstance("SHA-1").digest(d)
        val k16 = h.copyOfRange(0, 16)
        adjustOddParity(k16)
        return k16
    }

    private fun adjustOddParity(key: ByteArray) {
        for (i in key.indices) {
            var b = key[i].toInt() and 0xFE
            if (Integer.bitCount(b) % 2 == 0) b = b or 0x01
            key[i] = b.toByte()
        }
    }

    private fun to24ByteDes3Key(key16: ByteArray): ByteArray = key16 + key16.copyOfRange(0, 8)

    private fun des3CbcEncrypt(key16: ByteArray, data: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("DESede/CBC/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(to24ByteDes3Key(key16), "DESede"), IvParameterSpec(ByteArray(8)))
        return cipher.doFinal(data)
    }

    private fun des3CbcDecrypt(key16: ByteArray, data: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("DESede/CBC/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(to24ByteDes3Key(key16), "DESede"), IvParameterSpec(ByteArray(8)))
        return cipher.doFinal(data)
    }

    // ISO/IEC 9797-1 MAC Algorithm 3 (Retail MAC)
    private fun retailMac(key16: ByteArray, paddedData: ByteArray): ByteArray {
        val k1 = SecretKeySpec(key16.copyOfRange(0, 8), "DES")
        val k2 = SecretKeySpec(key16.copyOfRange(8, 16), "DES")
        val desEnc = Cipher.getInstance("DES/CBC/NoPadding")
        desEnc.init(Cipher.ENCRYPT_MODE, k1, IvParameterSpec(ByteArray(8)))
        val cbcOut = desEnc.doFinal(paddedData)
        val lastBlock = cbcOut.copyOfRange(cbcOut.size - 8, cbcOut.size)

        val desDec = Cipher.getInstance("DES/ECB/NoPadding")
        desDec.init(Cipher.DECRYPT_MODE, k2)
        val dec = desDec.doFinal(lastBlock)

        val desFin = Cipher.getInstance("DES/ECB/NoPadding")
        desFin.init(Cipher.ENCRYPT_MODE, k1)
        return desFin.doFinal(dec)
    }

    private fun pad80(data: ByteArray): ByteArray {
        val padLen = 8 - (data.size % 8)
        val out = ByteArray(data.size + padLen)
        System.arraycopy(data, 0, out, 0, data.size)
        out[data.size] = 0x80.toByte()
        return out
    }

    private fun unpad80(data: ByteArray): ByteArray {
        for (i in data.size - 1 downTo 0) {
            val v = data[i].toInt() and 0xFF
            if (v == 0x80) return data.copyOfRange(0, i)
            if (v != 0x00) break
        }
        return data
    }

    private fun buildTlv(tag: Int, value: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(tag and 0xFF)
        when {
            value.size < 0x80 -> out.write(value.size)
            value.size <= 0xFF -> {
                out.write(0x81)
                out.write(value.size)
            }
            else -> {
                out.write(0x82)
                out.write((value.size shr 8) and 0xFF)
                out.write(value.size and 0xFF)
            }
        }
        out.write(value)
        return out.toByteArray()
    }

    private fun readAsn1Length(buf: ByteArray, offset: Int): Pair<Int, Int> {
        if (offset >= buf.size) return -1 to offset
        val first = buf[offset].toInt() and 0xFF
        if (first < 0x80) return first to (offset + 1)
        val numBytes = first and 0x7F
        if (numBytes == 0 || numBytes > 3 || offset + 1 + numBytes > buf.size) return -1 to (offset + 1)
        var len = 0
        for (i in 0 until numBytes) {
            len = (len shl 8) or (buf[offset + 1 + i].toInt() and 0xFF)
        }
        return len to (offset + 1 + numBytes)
    }

    private fun maskMiddle(raw: String): String {
        val s = raw.trim()
        if (s.length <= 4) return s
        val head = if (s.length >= 10) 3 else 2
        val tail = if (s.length >= 10) 4 else 2
        return s.take(head) + "••••" + s.takeLast(tail)
    }

    private fun maskName(name: String): String {
        val s = name.trim()
        if (s.length <= 1) return s
        if (s.contains(" ")) {
            val parts = s.split(" ").filter { it.isNotEmpty() }
            return parts.first().take(1) + "*** " + (parts.lastOrNull()?.take(1) ?: "") + "**"
        }
        return s.take(1) + "*".repeat(minOf(3, s.length - 1))
    }

    private fun kv(label: String, masked: String, full: String = masked, sensitive: Boolean = false): JSONObject =
        JSONObject().apply {
            put("label", label)
            put("masked", masked)
            put("full", full)
            put("sensitive", sensitive)
        }

    private fun fail(msg: String): JSONObject = JSONObject().apply {
        put("ok", false)
        put("message", msg)
    }
}
