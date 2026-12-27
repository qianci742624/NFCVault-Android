package com.nfcvault.app

import android.nfc.Tag
import android.nfc.tech.NfcA
import org.json.JSONArray
import org.json.JSONObject

/**
 * NTAG213 / NTAG215 / NTAG216 底层硬件引擎：
 * 1. 读取全部内存页（Pages 0..N）与硬件扫描计数器 (READ_CNT 0x39)；
 * 2. 单页安全写入（保护 UID / 锁定位误写）；
 * 3. 可逆 32-bit 硬件密码保护（PWD / PACK / ACCESS / AUTH0）：设密码、验证密码、清除密码保护。
 */
object NtagHardwareEngine {

    private data class NtagSpec(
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

    private val SPEC_213 = NtagSpec("NTAG213", 45, 4, 39, 40, 41, 42, 43, 44)
    private val SPEC_215 = NtagSpec("NTAG215", 135, 4, 129, 130, 131, 132, 133, 134)
    private val SPEC_216 = NtagSpec("NTAG216", 231, 4, 225, 226, 227, 228, 229, 230)
    private val SPEC_UL  = NtagSpec("MIFARE Ultralight / 兼容", 16, 4, 15, -1, -1, -1, -1, -1)

    private fun detectSpec(nfcA: NfcA): NtagSpec {
        return try {
            val ver = nfcA.transceive(byteArrayOf(0x60))
            if (ver != null && ver.size >= 8 && (ver[2].toInt() and 0xFF) == 0x04) {
                when (ver[6].toInt() and 0xFF) {
                    0x0F -> SPEC_213
                    0x11 -> SPEC_215
                    0x13 -> SPEC_216
                    else -> SPEC_213
                }
            } else {
                SPEC_UL
            }
        } catch (_: Exception) {
            SPEC_UL
        }
    }

    private fun parseFixedHex(input: String, expectedLen: Int): ByteArray? {
        val clean = input.replace(Regex("[^0-9a-fA-F]"), "")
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
            val spec = detectSpec(nfcA)
            val (authOk, packHex) = authIfProvided(nfcA, passwordHex)
            if (!authOk) return fail(packHex)

            val counter = readCounterSafe(nfcA)
            val pagesArr = JSONArray()
            var p = 0
            while (p < spec.totalPages) {
                val chunk: ByteArray? = try {
                    nfcA.transceive(byteArrayOf(0x30, (p and 0xFF).toByte()))
                } catch (_: Exception) {
                    null
                }
                if (chunk == null || chunk.size < 4) {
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

            JSONObject().apply {
                put("ok", true)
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
                put("message", "已读取 ${spec.model} 共 ${pagesArr.length()} 页")
            }
        } catch (e: Exception) {
            fail("读取 NTAG 内存页失败：${e.message ?: "贴纸移开过快"}")
        } finally {
            try { nfcA.close() } catch (_: Exception) {}
        }
    }

    fun writePage(tag: Tag, pageIndex: Int, dataHex: String, passwordHex: String = ""): JSONObject {
        val data = parseFixedHex(dataHex, 4)
            ?: return fail("页数据必须为 4 字节（8 位十六进制，例如 03 10 D1 01）")
        if (pageIndex < 4) {
            return fail("禁止直接写入第 0–3 页（UID / 静态锁定位 / CC 头），以防砖卡")
        }
        val nfcA = NfcA.get(tag) ?: return fail("当前卡片不支持 NfcA 写页")
        return try {
            nfcA.connect()
            nfcA.timeout = 1200
            val spec = detectSpec(nfcA)
            if (pageIndex > spec.userEnd) {
                return fail("第 $pageIndex 页属于配置/锁定区（${spec.model} 用户区为 4..${spec.userEnd}），已拦截防误锁")
            }
            val (authOk, authMsg) = authIfProvided(nfcA, passwordHex)
            if (!authOk) return fail(authMsg)

            val cmd = byteArrayOf(0xA2.toByte(), (pageIndex and 0xFF).toByte(), data[0], data[1], data[2], data[3])
            nfcA.transceive(cmd)
            JSONObject().apply {
                put("ok", true)
                put("tool", "ntag_write_page")
                put("page", pageIndex)
                put("hex", NdefCodec.bytesToHex(data, " "))
                put("message", "已成功写入第 $pageIndex 页（${NdefCodec.bytesToHex(data, " ")}）")
            }
        } catch (e: Exception) {
            fail("写入第 $pageIndex 页失败：${e.message ?: "可能已设密码或只读"}")
        } finally {
            try { nfcA.close() } catch (_: Exception) {}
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
            val spec = detectSpec(nfcA)
            if (spec.pwdPage < 0) return fail("仅 NTAG213 / 215 / 216 支持硬件密码保护（当前：${spec.model}）")

            val (authOk, authMsg) = authIfProvided(nfcA, currentPwdHex)
            if (!authOk) return fail(authMsg)

            val cfgRead = nfcA.transceive(byteArrayOf(0x30, spec.cfg0Page.toByte()))
            if (cfgRead == null || cfgRead.size < 8) return fail("无法读取 NTAG 配置页")
            val cfg0 = cfgRead.copyOfRange(0, 4)
            val cfg1 = cfgRead.copyOfRange(4, 8)

            // 1. Write PWD (4 bytes)
            nfcA.transceive(byteArrayOf(0xA2.toByte(), spec.pwdPage.toByte(), newPwd[0], newPwd[1], newPwd[2], newPwd[3]))
            // 2. Write PACK ('V','L', 0, 0)
            nfcA.transceive(byteArrayOf(0xA2.toByte(), spec.packPage.toByte(), 0x56, 0x4C, 0x00, 0x00))
            // 3. Write ACCESS (bit7 = PROT: 1=read+write protect, 0=write protect only; AUTHLIM=0 unlimited)
            val accessByte = if (protectRead) 0x80.toByte() else 0x00.toByte()
            nfcA.transceive(byteArrayOf(0xA2.toByte(), spec.cfg1Page.toByte(), accessByte, cfg1[1], cfg1[2], cfg1[3]))
            // 4. Write AUTH0 = 0x04 (protect all user data pages starting from page 4)
            nfcA.transceive(byteArrayOf(0xA2.toByte(), spec.cfg0Page.toByte(), cfg0[0], cfg0[1], cfg0[2], 0x04))

            JSONObject().apply {
                put("ok", true)
                put("tool", "ntag_set_pwd")
                put("model", spec.model)
                put("uid", NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":"))
                put("protectRead", protectRead)
                put("message", "${spec.model} 已开启${if (protectRead) "读写" else "防篡改写"}密码保护（随时可凭密码清除）")
            }
        } catch (e: Exception) {
            fail("设置密码失败：${e.message ?: "若此前已有密码请先填写原密码"}")
        } finally {
            try { nfcA.close() } catch (_: Exception) {}
        }
    }

    fun clearPassword(tag: Tag, currentPwdHex: String): JSONObject {
        val nfcA = NfcA.get(tag) ?: return fail("当前卡片不支持 NTAG21x 密码保护")
        return try {
            nfcA.connect()
            nfcA.timeout = 1400
            val spec = detectSpec(nfcA)
            if (spec.pwdPage < 0) return fail("仅 NTAG213 / 215 / 216 支持硬件密码操作")

            val (authOk, authMsg) = authIfProvided(nfcA, currentPwdHex)
            if (!authOk) return fail(authMsg)

            val cfgRead = nfcA.transceive(byteArrayOf(0x30, spec.cfg0Page.toByte()))
            if (cfgRead == null || cfgRead.size < 8) return fail("无法读取配置页")
            val cfg0 = cfgRead.copyOfRange(0, 4)
            val cfg1 = cfgRead.copyOfRange(4, 8)

            // Disable AUTH0 (0xFF) & clear PROT bit
            nfcA.transceive(byteArrayOf(0xA2.toByte(), spec.cfg0Page.toByte(), cfg0[0], cfg0[1], cfg0[2], 0xFF.toByte()))
            nfcA.transceive(byteArrayOf(0xA2.toByte(), spec.cfg1Page.toByte(), 0x00, cfg1[1], cfg1[2], cfg1[3]))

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
            try { nfcA.close() } catch (_: Exception) {}
        }
    }

    fun verifyPassword(tag: Tag, pwdHex: String): JSONObject {
        val nfcA = NfcA.get(tag) ?: return fail("当前卡片不支持 NfcA 密码校验")
        return try {
            nfcA.connect()
            nfcA.timeout = 1200
            val spec = detectSpec(nfcA)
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
            try { nfcA.close() } catch (_: Exception) {}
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

    private fun fail(msg: String): JSONObject = JSONObject().apply {
        put("ok", false)
        put("message", msg)
    }
}
