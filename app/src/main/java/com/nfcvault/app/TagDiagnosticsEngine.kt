package com.nfcvault.app

import android.util.Log
import android.nfc.Tag
import android.nfc.tech.MifareClassic
import android.nfc.tech.NfcA
import org.json.JSONArray
import org.json.JSONObject

/**
 * Non-destructive sticker health check & magic card identification engine.
 * Probes NTAG lock bytes / CC / AUTH0 / counter and MIFARE Classic Gen1A backdoor / BCC.
 */
object TagDiagnosticsEngine {

    private const val TAG = "TagDiagnosticsEngine"

    internal data class VersionProbeInfo(val chipFamily: String, val cfgPage: Int)

    internal fun resolveVersionProbe(ver: ByteArray?): VersionProbeInfo? {
        if (ver == null || ver.size < 8) return null
        val vendorId = ver[1].toInt() and 0xFF
        val prodType = ver[2].toInt() and 0xFF
        val storageCode = ver[6].toInt() and 0xFF
        if (vendorId != 0x04) {
            return VersionProbeInfo(
                chipFamily = "非 NXP Type 2 (厂商 0x${String.format("%02X", vendorId)})",
                cfgPage = -1,
            )
        }
        return when (prodType) {
            0x04 -> when (storageCode) {
                0x0F -> VersionProbeInfo("NXP NTAG213 (144 B)", 41)
                0x11 -> VersionProbeInfo("NXP NTAG215 (504 B)", 131)
                0x13 -> VersionProbeInfo("NXP NTAG216 (888 B)", 227)
                else -> VersionProbeInfo("NXP NTAG 未知容量 (0x${String.format("%02X", storageCode)})", -1)
            }
            0x03 -> when (storageCode) {
                0x0B -> VersionProbeInfo("NXP Ultralight EV1 (48 B)", 16)
                0x0E -> VersionProbeInfo("NXP Ultralight EV1 (128 B)", 37)
                else -> VersionProbeInfo("NXP Ultralight EV1 (0x${String.format("%02X", storageCode)})", -1)
            }
            else -> VersionProbeInfo(
                "NXP Type 2 (0x${String.format("%02X", prodType)}/0x${String.format("%02X", storageCode)})",
                -1,
            )
        }
    }

    private data class NtagProbeOutcome(
        val chipFamily: String,
        val lockStatus: String,
        val passwordProtected: Boolean,
        val auth0Page: Int,
        val staticLocked: Boolean,
        val versionInfo: String,
        val resolvedCounter: Int,
    )

    private fun inspectNtagNfcA(
        tag: Tag,
        chipModel: String,
        maxSize: Int,
        writable: Boolean,
        initialCounter: Int,
        warnings: JSONArray,
    ): NtagProbeOutcome {
        var chipFamily = if (chipModel.contains("NTAG", ignoreCase = true)) chipModel else "NTAG / Ultralight"
        var lockStatus = if (maxSize > 0) (if (writable) "可写" else "已锁定只读") else "未知"
        var passwordProtected = false
        var auth0Page = -1
        var staticLocked = false
        var versionInfo = ""
        var resolvedCounter = initialCounter

        try {
            val nfcA = NfcA.get(tag)
            if (nfcA != null) {
                nfcA.connect()
                nfcA.timeout = 450
                try {
                    val ver = try { nfcA.transceive(byteArrayOf(0x60)) } catch (_: Exception) { null }
                    val probed = ver?.let(::resolveVersionProbe)
                    if (ver != null && probed != null) {
                        chipFamily = probed.chipFamily
                        versionInfo = NdefCodec.bytesToHex(ver, " ")
                        val cfgPage = probed.cfgPage
                        if (cfgPage > 0) {
                            val cfg = try { nfcA.transceive(byteArrayOf(0x30, cfgPage.toByte())) } catch (_: Exception) { null }
                            if (cfg != null && cfg.size >= 4) {
                                val a0 = cfg[3].toInt() and 0xFF
                                auth0Page = a0
                                if (a0 <= cfgPage) {
                                    passwordProtected = true
                                    warnings.put("已启用 NTAG 密码保护（起始页 $a0）")
                                }
                            }
                        }
                    }
                    val p0 = try { nfcA.transceive(byteArrayOf(0x30, 0x00)) } catch (_: Exception) { null }
                    if (p0 != null && p0.size >= 16) {
                        val lock0 = p0[10].toInt() and 0xFF
                        val lock1 = p0[11].toInt() and 0xFF
                        if (lock0 != 0 || lock1 != 0) {
                            staticLocked = true
                            warnings.put(
                                "静态锁定位非零（0x${String.format("%02X", lock0)} 0x${String.format("%02X", lock1)}），部分页已永久锁死"
                            )
                        }
                        if ((p0[15].toInt() and 0x0F) == 0x0F) {
                            lockStatus = "CC 已标记只读（不可改写）"
                            warnings.put("Capability Container 写权限已关闭")
                        }
                    }
                    if (resolvedCounter < 0) {
                        resolvedCounter = NtagHardwareEngine.readCounterSafe(nfcA)
                    }
                } finally {
                    try { nfcA.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "NTAG diagnostic probe failed", e)
        }

        if (staticLocked) lockStatus = "硬件锁定位已触发"
        else if (passwordProtected) lockStatus = "已设 NTAG 密码保护（可逆）"
        else if (!writable && maxSize > 0 && !lockStatus.startsWith("CC ")) lockStatus = "已锁定只读"

        return NtagProbeOutcome(chipFamily, lockStatus, passwordProtected, auth0Page, staticLocked, versionInfo, resolvedCounter)
    }

    private fun probeMifareSector0Bcc(tag: Tag, warnings: JSONArray): Boolean? {
        var bccValid: Boolean? = null
        try {
            val mc = MifareClassic.get(tag) ?: return null
            try {
                mc.connect()
                mc.timeout = 400
                val authed = mc.authenticateSectorWithKeyA(0, MifareClassic.KEY_DEFAULT) ||
                    mc.authenticateSectorWithKeyB(0, MifareClassic.KEY_DEFAULT)
                if (authed) {
                    val b0 = mc.readBlock(0)
                    if (b0 != null && b0.size == 16 && (tag.id?.size ?: 0) == 4) {
                        val calcBcc = (b0[0].toInt() xor b0[1].toInt() xor b0[2].toInt() xor b0[3].toInt()) and 0xFF
                        bccValid = calcBcc == (b0[4].toInt() and 0xFF)
                        if (bccValid == false) {
                            warnings.put("0 块 BCC 校验异常（可能是改号失败的魔术卡）")
                        }
                    }
                }
            } finally {
                try { mc.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
            }
        } catch (e: Exception) {
            Log.w(TAG, "M1 sector-0 BCC probe failed", e)
        }
        return bccValid
    }

    private fun probeGen1aBackdoor(tag: Tag): Boolean {
        var gen1aDetected = false
        try {
            val nfcA = NfcA.get(tag) ?: return false
            try {
                nfcA.connect()
                nfcA.timeout = 300
                try { nfcA.transceive(byteArrayOf(0x50, 0x00)) } catch (_: Exception) { /* ISO14443A HALT expects no response */ }
                val r40 = try { nfcA.transceive(byteArrayOf(0x40)) } catch (_: Exception) { null }
                if (r40 != null && r40.size == 1 && (r40[0].toInt() and 0x0F) == 0x0A) {
                    gen1aDetected = true
                }
            } finally {
                try { nfcA.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Gen1A backdoor probe failed", e)
        }
        return gen1aDetected
    }

    fun inspectHealth(
        tag: Tag,
        ndefSize: Int,
        maxSize: Int,
        writable: Boolean,
        sakHex: String,
        techs: List<String>,
        chipModel: String,
        ntagCounter: Int
    ): JSONObject {
        val warnings = JSONArray()
        var chipFamily = chipModel.ifBlank { "未知 NFC 标签" }
        var magicType = "标准非魔术卡"
        var lockStatus = if (maxSize > 0) (if (writable) "可写" else "已锁定只读") else "未知"
        var passwordProtected = false
        var auth0Page = -1
        var staticLocked = false
        var bccValid: Boolean? = null
        var versionInfo = ""
        var resolvedCounter = ntagCounter

        val isM1 = "MifareClassic" in techs || sakHex in setOf("08", "18", "28", "88")
        val isNtag = sakHex == "00" && "NfcA" in techs

        if (isNtag) {
            val ntagRes = inspectNtagNfcA(tag, chipModel, maxSize, writable, ntagCounter, warnings)
            chipFamily = ntagRes.chipFamily
            magicType = "普通 NTAG / Type 2 贴纸"
            lockStatus = ntagRes.lockStatus
            passwordProtected = ntagRes.passwordProtected
            auth0Page = ntagRes.auth0Page
            staticLocked = ntagRes.staticLocked
            versionInfo = ntagRes.versionInfo
            resolvedCounter = ntagRes.resolvedCounter
        }

        if (isM1) {
            chipFamily = when (sakHex) {
                "18" -> "MIFARE Classic 4K"
                "08" -> "MIFARE Classic 1K"
                "28" -> "MIFARE Classic 1K (仿卡/复合)"
                "88" -> "Infineon MIFARE 1K"
                else -> "MIFARE Classic"
            }
            lockStatus = "扇区密钥访问控制"
            // Read MifareClassic sector 0 / BCC FIRST so Gen1A HALT probe never disrupts standard M1 reads
            bccValid = probeMifareSector0Bcc(tag, warnings)
            val gen1aDetected = probeGen1aBackdoor(tag)
            magicType = when {
                gen1aDetected -> "Gen1A (UID 后门魔术卡)"
                sakHex == "28" -> "疑似复合 / 模拟 M1 卡"
                bccValid == false -> "疑似 CUID / 魔术卡（0 块 BCC 异常）"
                else -> "标准 M1 或 CUID / FUID（需写 0 块验证）"
            }
        }

        if (!isM1 && !isNtag && "IsoDep" in techs) {
            chipFamily = if (chipModel.isNotBlank()) chipModel else "ISO-DEP 智能卡 / CPU 卡"
            magicType = "CPU / 银行 / 交通卡（不支持 NDEF 写入）"
            if (maxSize == 0) lockStatus = "非标准 NDEF 贴纸"
        }

        val capacityPct = if (maxSize > 0) ((ndefSize * 100) / maxSize).coerceIn(0, 100) else 0
        if (maxSize > 0 && capacityPct >= 85) {
            warnings.put("容量已用 $capacityPct%，继续追加记录可能超限")
        }

        val score = when {
            warnings.length() > 0 && (staticLocked || bccValid == false) -> "注意"
            passwordProtected -> "受保护"
            !writable && maxSize > 0 -> "只读"
            else -> "良好"
        }

        val summaryParts = mutableListOf(chipFamily, magicType)
        if (maxSize > 0) summaryParts.add("$ndefSize/$maxSize B ($capacityPct%)")
        if (resolvedCounter >= 0) summaryParts.add("计数 $resolvedCounter")

        return JSONObject().apply {
            put("chipFamily", chipFamily)
            put("magicType", magicType)
            put("capacityUsed", ndefSize)
            put("capacityMax", maxSize)
            put("capacityPct", capacityPct)
            put("lockStatus", lockStatus)
            put("staticLocked", staticLocked)
            put("passwordProtected", passwordProtected)
            put("auth0Page", auth0Page)
            put("counter", resolvedCounter)
            if (bccValid != null) put("bccValid", bccValid)
            if (versionInfo.isNotEmpty()) put("versionHex", versionInfo)
            put("score", score)
            put("warnings", warnings)
            put("summary", summaryParts.joinToString(" · "))
        }
    }

    fun runCheckup(tag: Tag): JSONObject {
        val inspected = NdefCodec.inspectTag(tag)
        val health = inspected.optJSONObject("health") ?: JSONObject()
        return JSONObject().apply {
            put("ok", true)
            put("uid", inspected.optString("uid", ""))
            put("sak", inspected.optString("sak", ""))
            put("atqa", inspected.optString("atqa", ""))
            put("ats", inspected.optString("ats", ""))
            put("techs", inspected.optString("techs", ""))
            put("chipModel", inspected.optString("chipModel", ""))
            put("hasNdef", inspected.optBoolean("hasNdef", false))
            put("ndefBase64", inspected.optString("ndefBase64", ""))
            put("ndefReadStatus", inspected.optString("ndefReadStatus", ""))
            put("ndefSize", inspected.optInt("ndefSize", 0))
            put("maxSize", inspected.optInt("maxSize", 0))
            put("writable", inspected.optBoolean("writable", false))
            put("health", health)
            put("message", "体检完成 · ${health.optString("chipFamily", inspected.optString("chipModel", "NFC 标签"))}")
        }
    }
}
