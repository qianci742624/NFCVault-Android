package com.nfcvault.app

import android.nfc.TagLostException
import android.util.Base64
import android.nfc.Tag
import android.nfc.tech.NfcA
import org.json.JSONArray
import org.json.JSONObject
import java.security.SecureRandom

/**
 * NTAG213 / NTAG215 / NTAG216 底层硬件引擎：
 * 1. 读取全部内存页（Pages 0..N）与硬件扫描计数器 (READ_CNT 0x39)；
 * 2. 单页安全写入（保护 UID / 锁定位误写）；
 * 3. 可逆 32-bit 硬件密码保护（PWD / PACK / ACCESS / AUTH0）：设密码、验证密码、清除密码保护。
 */
object NtagHardwareEngine {

    internal data class NtagSpec(
        val model: String,
        val totalPages: Int,
        val userStart: Int,
        val userEnd: Int,
        val dynLockPage: Int,
        val cfg0Page: Int,
        val cfg1Page: Int,
        val pwdPage: Int,
        val packPage: Int,
    )

    internal data class SpecDetectResult(val spec: NtagSpec?, val error: String = "")

    internal val SPEC_213 = NtagSpec("NTAG213", 45, 4, 39, 40, 41, 42, 43, 44)
    internal val SPEC_215 = NtagSpec("NTAG215", 135, 4, 129, 130, 131, 132, 133, 134)
    internal val SPEC_216 = NtagSpec("NTAG216", 231, 4, 225, 226, 227, 228, 229, 230)
    internal val SPEC_UL_EV1_48  = NtagSpec("MIFARE Ultralight EV1 (48B)", 20, 4, 15, -1, 16, 17, 18, 19)
    internal val SPEC_UL_EV1_128 = NtagSpec("MIFARE Ultralight EV1 (128B)", 41, 4, 35, 36, 37, 38, 39, 40)
    internal val SPEC_UL  = NtagSpec("MIFARE Ultralight / 兼容", 16, 4, 15, -1, -1, -1, -1, -1)

    private val KNOWN_DUMP_USER_END = mapOf(
        16 to 15,    // MIFARE Ultralight
        20 to 15,    // MIFARE Ultralight EV1 (48B)
        41 to 35,    // MIFARE Ultralight EV1 (128B)
        45 to 39,    // NTAG213
        135 to 129,  // NTAG215
        231 to 225,  // NTAG216
    )

    private val secureRandom = SecureRandom()

    internal fun resolveSpecFromGetVersion(ver: ByteArray?): SpecDetectResult {
        if (ver != null && ver.size >= 8) {
            val vendorId = ver[1].toInt() and 0xFF
            val prodType = ver[2].toInt() and 0xFF
            val storageCode = ver[6].toInt() and 0xFF
            if (vendorId == 0x04 && prodType == 0x04) {
                return when (storageCode) {
                    0x0F -> SpecDetectResult(SPEC_213)
                    0x11 -> SpecDetectResult(SPEC_215)
                    0x13 -> SpecDetectResult(SPEC_216)
                    else -> SpecDetectResult(
                        null,
                        "无法识别该 NTAG 芯片存储容量码（0x${String.format("%02X", storageCode)}），已中止操作以防越界损坏"
                    )
                }
            }
            if (vendorId == 0x04 && prodType == 0x03) {
                return when (storageCode) {
                    0x0B -> SpecDetectResult(SPEC_UL_EV1_48)
                    0x0E -> SpecDetectResult(SPEC_UL_EV1_128)
                    else -> SpecDetectResult(
                        null,
                        "无法识别该 Ultralight EV1 存储容量码（0x${String.format("%02X", storageCode)}），已中止操作以防越界损坏"
                    )
                }
            }
            if (vendorId != 0x04) {
                return SpecDetectResult(
                    null,
                    "无法识别非 NXP 芯片的 GET_VERSION 厂商码（0x${String.format("%02X", vendorId)}），已中止操作以防越界损坏"
                )
            }
        }
        return SpecDetectResult(SPEC_UL)
    }

    private fun detectSpec(nfcA: NfcA): SpecDetectResult {
        return try {
            val ver = nfcA.transceive(byteArrayOf(0x60))
            resolveSpecFromGetVersion(ver)
        } catch (e: TagLostException) {
            throw e
        } catch (_: Exception) {
            SpecDetectResult(SPEC_UL)
        }
    }

    private fun parseFixedHex(input: String, expectedLen: Int): ByteArray? {
        val clean = NdefHceService.parseStrictHexBytesString(input) ?: return null
        if (clean.length != expectedLen * 2) return null
        return ByteArray(expectedLen) { i ->
            clean.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
    }

    private fun authIfProvided(nfcA: NfcA, passwordHex: String): Pair<Boolean, String> {
        val clean = passwordHex.trim()
        if (clean.isEmpty()) return true to ""
        val pwd = parseFixedHex(clean, 4)
            ?: return false to "密码必须为 4 字节（8 位十六进制，如 12345678）"
        return try {
            val resp = nfcA.transceive(byteArrayOf(0x1B, pwd[0], pwd[1], pwd[2], pwd[3]))
            if (resp != null && resp.size >= 2) {
                true to NdefCodec.bytesToHex(resp.copyOf(2), "")
            } else {
                false to "密码校验失败（无 PACK 返回）"
            }
        } catch (e: Exception) {
            false to "密码错误或贴纸不支持 PWD_AUTH：${e.message ?: "认证失败"}"
        }
    }

    fun readCounterSafe(nfcA: NfcA): Int {
        return try {
            val r = nfcA.transceive(byteArrayOf(0x39, 0x02))
            if (r != null && r.size >= 3) {
                (r[0].toInt() and 0xFF) or
                    ((r[1].toInt() and 0xFF) shl 8) or
                    ((r[2].toInt() and 0xFF) shl 16)
            } else -1
        } catch (_: Exception) {
            -1
        }
    }

    fun dumpPages(tag: Tag, passwordHex: String = ""): JSONObject {
        val nfcA = NfcA.get(tag) ?: return fail("当前卡片不支持 NfcA / NTAG 页读取")
        val uidHex = NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":")
        return try {
            nfcA.connect()
            nfcA.timeout = 1200
            val det = detectSpec(nfcA)
            val spec = det.spec ?: return fail(det.error)
            val (authOk, packHex) = authIfProvided(nfcA, passwordHex)
            if (!authOk) return fail(packHex)

            val counter = readCounterSafe(nfcA)
            val pagesArr = JSONArray()
            val rawDumpBytes = ByteArray(spec.totalPages * 4)
            var p = 0
            var unreadPages = 0
            var unreadUserPages = 0
            while (p < spec.totalPages) {
                val chunk: ByteArray? = try {
                    nfcA.transceive(byteArrayOf(0x30, (p and 0xFF).toByte()))
                } catch (e: TagLostException) {
                    throw e
                } catch (_: Exception) {
                    null
                }
                if (chunk == null || chunk.size < 4) {
                    unreadPages += 1
                    if (p in spec.userStart..spec.userEnd) unreadUserPages += 1
                    val row = JSONObject().apply {
                        put("page", p)
                        put("hex", "LOCKED")
                        put("ascii", "••••")
                        put("region", regionOf(spec, p))
                        put("locked", true)
                    }
                    pagesArr.put(row)
                    p += 1
                    continue
                }
                val pagesInChunk = minOf(chunk.size / 4, spec.totalPages - p)
                for (k in 0 until pagesInChunk) {
                    val pageNum = p + k
                    val slice = chunk.copyOfRange(k * 4, k * 4 + 4)
                    if (pageNum in 0 until spec.totalPages) {
                        System.arraycopy(slice, 0, rawDumpBytes, pageNum * 4, 4)
                    }
                    val ascii = slice.map { b ->
                        val c = b.toInt() and 0xFF
                        if (c in 0x20..0x7E) c.toChar() else '.'
                    }.joinToString("")
                    pagesArr.put(JSONObject().apply {
                        put("page", pageNum)
                        put("hex", NdefCodec.bytesToHex(slice, " "))
                        put("ascii", ascii)
                        put("region", regionOf(spec, pageNum))
                        put("locked", false)
                    })
                }
                p += maxOf(1, pagesInChunk)
            }

            var auth0Val = -1
            if (spec.cfg0Page in 0 until pagesArr.length()) {
                val cfgHex = pagesArr.optJSONObject(spec.cfg0Page)?.optString("hex", "") ?: ""
                val parts = cfgHex.trim().split(Regex("\\s+"))
                if (parts.size == 4) auth0Val = parts[3].toIntOrNull(16) ?: -1
            }

            buildReadDumpResult(
                uidHex = uidHex,
                spec = spec,
                counter = counter,
                auth0Val = auth0Val,
                packHex = packHex,
                pagesArr = pagesArr,
                rawDumpBytes = rawDumpBytes,
                unreadPages = unreadPages,
                unreadUserPages = unreadUserPages,
            )
        } catch (e: Exception) {
            fail("读取 NTAG 内存页失败：${e.message ?: "贴纸移开过快"}")
        } finally {
            try { nfcA.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
        }
    }

    fun writePage(tag: Tag, pageIndex: Int, dataHex: String, passwordHex: String = ""): JSONObject {
        val data = parseFixedHex(dataHex, 4)
            ?: return fail("页数据必须为 4 字节（8 位十六进制，例如 03 10 D1 01）")
        if (pageIndex < 4) {
            return fail("禁止直接写入第 0–3 页（UID / 静态锁定位 / CC 头），以防砖卡")
        }
        val nfcA = NfcA.get(tag) ?: return fail("当前卡片不支持 NfcA 写页")
        val uidHex = NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":")
        return try {
            nfcA.connect()
            nfcA.timeout = 1200
            val det = detectSpec(nfcA)
            val spec = det.spec ?: return fail(det.error)
            if (pageIndex > spec.userEnd) {
                return fail("第 $pageIndex 页属于配置/锁定区（${spec.model} 用户区为 4..${spec.userEnd}），已拦截防误锁")
            }
            val (authOk, authMsg) = authIfProvided(nfcA, passwordHex)
            if (!authOk) return fail(authMsg)

            writePageChecked(nfcA, pageIndex, data[0], data[1], data[2], data[3], "P$pageIndex")
            JSONObject().apply {
                put("ok", true)
                put("tool", "ntag_write_page")
                put("uid", uidHex)
                put("page", pageIndex)
                put("hex", NdefCodec.bytesToHex(data, " "))
                put("message", "已成功写入第 $pageIndex 页（${NdefCodec.bytesToHex(data, " ")}）")
            }
        } catch (e: Exception) {
            fail("写入第 $pageIndex 页失败：${e.message ?: "可能已设密码或只读"}")
        } finally {
            try { nfcA.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
        }
    }

    fun writeUserPagesDump(tag: Tag, dumpBase64: String, passwordHex: String = ""): JSONObject {
        val dumpBytes = try {
            Base64.decode(dumpBase64, Base64.DEFAULT)
        } catch (_: Exception) {
            return fail("NTAG .bin 数据格式无效")
        }
        if (dumpBytes.size < 16 || dumpBytes.size > 1024 || dumpBytes.size % 4 != 0) {
            return fail("NTAG .bin 文件大小异常（${dumpBytes.size} B，需为 16..1024 B 且按 4 字节页对齐）")
        }
        val nfcA = NfcA.get(tag) ?: return fail("当前卡片不支持 NfcA / NTAG 回写")
        val uidHex = NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":")
        return try {
            nfcA.connect()
            nfcA.timeout = 1400
            val det = detectSpec(nfcA)
            val spec = det.spec ?: return fail(det.error)
            val (authOk, authMsg) = authIfProvided(nfcA, passwordHex)
            if (!authOk) return fail(authMsg)

            val dumpPages = dumpBytes.size / 4
            if (dumpPages <= spec.userStart) {
                return fail(".bin 数据页数不足（仅 $dumpPages 页，未包含第 ${spec.userStart} 页及之后的用户数据）")
            }
            if (spec == SPEC_UL && dumpPages > spec.totalPages) {
                return fail("目标芯片未响应 GET_VERSION（降级识别为 16 页 Ultralight），拒绝截断回写 $dumpPages 页 .bin 数据")
            }
            // Reject silent truncation if .bin has non-zero user-page data beyond smaller target chip capacity (e.g. NTAG215 -> NTAG213)
            if (hasOverflowNonZeroData(dumpBytes, spec.userEnd)) {
                return fail(".bin 包含超出 ${spec.model} 用户区（P${spec.userStart}..P${spec.userEnd}）的有效数据，已拦截写入以防截断损坏")
            }
            val startPage = spec.userStart
            val endPage = minOf(spec.userEnd, dumpPages - 1)
            var written = 0
            for (page in startPage..endPage) {
                val off = page * 4
                writePageChecked(
                    nfcA,
                    page,
                    dumpBytes[off],
                    dumpBytes[off + 1],
                    dumpBytes[off + 2],
                    dumpBytes[off + 3],
                    "P$page"
                )
                written += 1
            }
            JSONObject().apply {
                put("ok", true)
                put("tool", "ntag_write_dump")
                put("uid", uidHex)
                put("model", spec.model)
                put("startPage", startPage)
                put("endPage", endPage)
                put("writtenPages", written)
                put("message", "已安全回写 ${spec.model} 用户区 P$startPage..P$endPage（共 $written 页，已自动跳过 UID/锁定位/配置页）")
            }
        } catch (e: Exception) {
            fail("回写 NTAG .bin 失败：${e.message ?: "贴纸移开过快或已设密码"}")
        } finally {
            try { nfcA.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
        }
    }

    fun setPassword(
        tag: Tag,
        newPwdHex: String,
        currentPwdHex: String = "",
        protectRead: Boolean = false
    ): JSONObject {
        val newPwd = parseFixedHex(newPwdHex, 4)
            ?: return fail("新密码必须为 4 字节（8 位十六进制，如 A1B2C3D4）")
        val nfcA = NfcA.get(tag) ?: return fail("当前卡片不支持 NTAG21x 密码保护")
        return try {
            nfcA.connect()
            nfcA.timeout = 1400
            val det = detectSpec(nfcA)
            val spec = det.spec ?: return fail(det.error)
            if (spec.pwdPage < 0) return fail("仅 NTAG213 / 215 / 216 支持硬件密码保护（当前：${spec.model}）")

            val (authOk, authMsg) = authIfProvided(nfcA, currentPwdHex)
            if (!authOk) return fail(authMsg)

            val cfgRead = nfcA.transceive(byteArrayOf(0x30, spec.cfg0Page.toByte()))
            if (cfgRead == null || cfgRead.size < 8) return fail("无法读取 NTAG 配置页")
            val cfg0 = cfgRead.copyOfRange(0, 4)
            val cfg1 = cfgRead.copyOfRange(4, 8)

            // Generate random 2-byte PACK per tag and echo it back to the user
            val packBytes = ByteArray(2).also { secureRandom.nextBytes(it) }
            val packHex = NdefCodec.bytesToHex(packBytes, "")
            // 1. Write PWD (4 bytes) with 0x0A ACK check
            writePageChecked(nfcA, spec.pwdPage, newPwd[0], newPwd[1], newPwd[2], newPwd[3], "PWD")
            // 2. Write randomized PACK (2 bytes + 2 RFU zero bytes) with 0x0A ACK check
            writePageChecked(nfcA, spec.packPage, packBytes[0], packBytes[1], 0x00, 0x00, "PACK")
            // 3. Write ACCESS: preserve lower 7 bits (NFC_CNT_EN / AUTHLIM etc.) and set bit7 = PROT
            val accessByte = ((cfg1[0].toInt() and 0x7F) or (if (protectRead) 0x80 else 0x00)).toByte()
            writePageChecked(nfcA, spec.cfg1Page, accessByte, cfg1[1], cfg1[2], cfg1[3], "ACCESS")
            // 4. Write AUTH0 = 0x04 (protect all user data pages starting from page 4)
            writePageChecked(nfcA, spec.cfg0Page, cfg0[0], cfg0[1], cfg0[2], 0x04, "AUTH0")

            JSONObject().apply {
                put("ok", true)
                put("tool", "ntag_set_pwd")
                put("model", spec.model)
                put("pack", packHex)
                put("uid", NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":"))
                put("protectRead", protectRead)
                put("message", "${spec.model} 已开启${if (protectRead) "读写" else "防篡改写"}密码保护（随机 PACK=$packHex）")
            }
        } catch (e: Exception) {
            fail("设置密码失败：${e.message ?: "若此前已有密码请先填写原密码"}")
        } finally {
            try { nfcA.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
        }
    }

    fun clearPassword(tag: Tag, currentPwdHex: String): JSONObject {
        val nfcA = NfcA.get(tag) ?: return fail("当前卡片不支持 NTAG21x 密码保护")
        return try {
            nfcA.connect()
            nfcA.timeout = 1400
            val det = detectSpec(nfcA)
            val spec = det.spec ?: return fail(det.error)
            if (spec.pwdPage < 0) return fail("仅 NTAG213 / 215 / 216 支持硬件密码操作")

            val (authOk, authMsg) = authIfProvided(nfcA, currentPwdHex)
            if (!authOk) return fail(authMsg)

            val cfgRead = nfcA.transceive(byteArrayOf(0x30, spec.cfg0Page.toByte()))
            if (cfgRead == null || cfgRead.size < 8) return fail("无法读取配置页")
            val cfg0 = cfgRead.copyOfRange(0, 4)
            val cfg1 = cfgRead.copyOfRange(4, 8)

            // 1. Disable AUTH0 (0xFF) & clear PROT bit while preserving lower 7 ACCESS bits
            writePageChecked(nfcA, spec.cfg0Page, cfg0[0], cfg0[1], cfg0[2], 0xFF.toByte(), "AUTH0")
            val clearedAccess = (cfg1[0].toInt() and 0x7F).toByte()
            writePageChecked(nfcA, spec.cfg1Page, clearedAccess, cfg1[1], cfg1[2], cfg1[3], "ACCESS")
            // 2. Truly clear PWD (factory default FF FF FF FF) and PACK (00 00 00 00) pages
            writePageChecked(nfcA, spec.pwdPage, 0xFF.toByte(), 0xFF.toByte(), 0xFF.toByte(), 0xFF.toByte(), "PWD")
            writePageChecked(nfcA, spec.packPage, 0x00, 0x00, 0x00, 0x00, "PACK")

            JSONObject().apply {
                put("ok", true)
                put("tool", "ntag_clear_pwd")
                put("model", spec.model)
                put("uid", NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":"))
                put("message", "${spec.model} 密码保护已解除，已恢复自由读写")
            }
        } catch (e: Exception) {
            fail("解除密码失败：${e.message ?: "密码不正确或贴纸移开过快"}")
        } finally {
            try { nfcA.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
        }
    }

    internal fun validateVerifyPasswordInput(pwdHex: String): String? {
        val clean = pwdHex.trim()
        if (clean.isEmpty()) return "请输入要验证的 4 字节密码（8 位十六进制）"
        if (parseFixedHex(clean, 4) == null) return "密码必须为 4 字节（8 位十六进制，如 12345678）"
        return null
    }

    fun verifyPassword(tag: Tag, pwdHex: String): JSONObject {
        validateVerifyPasswordInput(pwdHex)?.let { return fail(it) }
        val nfcA = NfcA.get(tag) ?: return fail("当前卡片不支持 NfcA 密码校验")
        return try {
            nfcA.connect()
            nfcA.timeout = 1200
            val det = detectSpec(nfcA)
            val spec = det.spec ?: return fail(det.error)
            val (ok, packOrErr) = authIfProvided(nfcA, pwdHex)
            if (!ok) return fail(packOrErr)
            JSONObject().apply {
                put("ok", true)
                put("tool", "ntag_verify_pwd")
                put("model", spec.model)
                put("pack", packOrErr)
                put("uid", NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":"))
                put("message", "密码验证通过！${spec.model} 返回 PACK=$packOrErr")
            }
        } catch (e: Exception) {
            fail("密码验证失败：${e.message ?: "认证拒绝"}")
        } finally {
            try { nfcA.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
        }
    }

    private fun writePageChecked(
        nfcA: NfcA,
        page: Int,
        b0: Byte,
        b1: Byte,
        b2: Byte,
        b3: Byte,
        label: String
    ) {
        val resp = nfcA.transceive(byteArrayOf(0xA2.toByte(), page.toByte(), b0, b1, b2, b3))
        val ackOk = resp != null && resp.isNotEmpty() && (resp[0].toInt() and 0x0F) == 0x0A
        if (!ackOk) {
            val got = if (resp == null || resp.isEmpty()) "无应答" else NdefCodec.bytesToHex(resp, " ")
            throw IllegalStateException("$label 页写入被拒绝（未收到 ACK 0x0A，返回：$got）")
        }
    }

    private fun regionOf(spec: NtagSpec, page: Int): String = when {
        page <= 2 -> "UID/LOCK"
        page == 3 -> "CC"
        page in spec.userStart..spec.userEnd -> "USER"
        page == spec.dynLockPage -> "DYN_LOCK"
        page == spec.cfg0Page || page == spec.cfg1Page -> "CFG"
        page == spec.pwdPage || page == spec.packPage -> "PWD/PACK"
        else -> "SYS"
    }

    internal fun buildReadDumpResult(
        uidHex: String,
        spec: NtagSpec,
        counter: Int,
        auth0Val: Int,
        packHex: String,
        pagesArr: JSONArray,
        rawDumpBytes: ByteArray,
        unreadPages: Int,
        unreadUserPages: Int = unreadPages,
    ): JSONObject {
        val complete = unreadPages == 0
        val dumpB64 = if (complete) java.util.Base64.getEncoder().encodeToString(rawDumpBytes) else ""
        val msg = if (complete) {
            "已读取 ${spec.model} 共 ${pagesArr.length()} 页"
        } else {
            "部分读取 ${spec.model}：有 $unreadPages 页读取失败/受保护（已禁止导出完整备份与回写，以防零值覆盖目标贴纸）"
        }
        return JSONObject().apply {
            put("ok", complete)
            put("complete", complete)
            put("partial", !complete)
            put("unreadPages", unreadPages)
            put("unreadUserPages", unreadUserPages)
            put("tool", "ntag_dump")
            put("uid", uidHex)
            put("model", spec.model)
            put("totalPages", spec.totalPages)
            put("userStart", spec.userStart)
            put("userEnd", spec.userEnd)
            put("counter", counter)
            put("auth0", auth0Val)
            put("passwordProtected", auth0Val in 0 until spec.totalPages)
            put("pack", packHex)
            put("pages", pagesArr)
            put("dumpBase64", dumpB64)
            put("message", msg)
        }
    }

    internal fun hasOverflowNonZeroData(dumpBytes: ByteArray, userEnd: Int): Boolean {
        val dumpPages = dumpBytes.size / 4
        if (dumpPages - 1 <= userEnd) return false
        // Standard full-chip dumps include factory non-zero lock/CFG/PWD pages after sourceUserEnd;
        // only inspect user-data pages in (userEnd + 1)..sourceUserEnd. Non-standard dump sizes check to end.
        val sourceUserEnd = KNOWN_DUMP_USER_END[dumpPages] ?: (dumpPages - 1)
        if (sourceUserEnd <= userEnd) return false
        val overflowStart = (userEnd + 1) * 4
        val overflowEnd = minOf(dumpBytes.size, (sourceUserEnd + 1) * 4)
        return (overflowStart until overflowEnd).any { dumpBytes[it].toInt() != 0 }
    }

    private fun fail(msg: String): JSONObject = JSONObject().apply {
        put("ok", false)
        put("message", msg)
    }
}
