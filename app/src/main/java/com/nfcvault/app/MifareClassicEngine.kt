package com.nfcvault.app

import android.nfc.TagLostException
import android.util.Log
import android.nfc.Tag
import android.nfc.tech.MifareClassic
import android.nfc.tech.NfcA
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream

/**
 * MIFARE Classic (M1) 扇区读写 & CUID/FUID 实体写卡引擎（无需 Root）：
 * 1. 内置 24 组常见默认密钥字典 + 用户自定义密钥，逐扇区认证并读取全部 16 字节块；
 * 2. 导出/导入标准二进制 .mfd / .dump 转储；
 * 3. CUID / FUID Gen2 卡片 0 扇区 0 块（自定义 4 字节 UID + 自动计算 BCC）直写与整卡写入。
 */
object MifareClassicEngine {

    private const val TAG = "MifareClassicEngine"

    private val DEFAULT_KEY_HEXES = listOf(
        "FFFFFFFFFFFF",
        "A0A1A2A3A4A5",
        "D3F7D3F7D3F7",
        "000000000000",
        "B0B1B2B3B4B5",
        "4D3A99C351DD",
        "1A982C7E459A",
        "AABBCCDDEEFF",
        "714C5C886E97",
        "587EE5F9350F",
        "A0478CC39091",
        "533CB6C723F6",
        "8FD0A4F256E9",
        "123456789ABC",
        "A0B0C0D0E0F0",
        "A1B1C1D1E1F1",
        "B5FF67CBA951",
        "26973EA74321",
        "EB0A8FF88ADE",
        "5C8FF9990DA2",
        "D01AFEEB890A",
        "75CCB59C9BED",
        "4B791BEA7BCC",
        "FC00018778F7"
    )

    val defaultKeyCount: Int
        get() = DEFAULT_KEY_HEXES.size

    private fun parseKeys(
        extraKeysText: String,
        savedDictKeys: List<String> = emptyList(),
        useDefaults: Boolean = true
    ): List<ByteArray> {
        val list = mutableListOf<ByteArray>()
        val seen = HashSet<String>()
        fun addHex(raw: String) {
            val clean = raw.replace(Regex("[^0-9a-fA-F]"), "").uppercase()
            if (clean.length == 12 && seen.add(clean)) {
                list.add(ByteArray(6) { i -> clean.substring(i * 2, i * 2 + 2).toInt(16).toByte() })
            }
        }
        // 1. Ad-hoc user keys first, 2. Saved custom dictionary, 3. Built-in defaults
        for (line in extraKeysText.split(Regex("""[\s,;]+"""))) {
            if (line.isNotBlank()) addHex(line)
        }
        for (k in savedDictKeys) addHex(k)
        if (useDefaults || list.isEmpty()) {
            for (k in DEFAULT_KEY_HEXES) addHex(k)
        }
        return list
    }

    internal fun isValidBlock0Bcc(block0: ByteArray): Boolean {
        if (block0.size < 5) return false
        val calc = (block0[0].toInt() xor block0[1].toInt() xor block0[2].toInt() xor block0[3].toInt()) and 0xFF
        return calc == (block0[4].toInt() and 0xFF)
    }

    private data class SectorAuthInfo(
        val ok: Boolean,
        val foundA: String,
        val foundB: String,
        val keyABytes: ByteArray?,
        val keyBBytes: ByteArray?,
        var activeIsKeyB: Boolean,
    )

    private fun switchAlternateSectorKey(mc: MifareClassic, sector: Int, auth: SectorAuthInfo): Boolean {
        return try {
            val switched = if (auth.activeIsKeyB && auth.keyABytes != null) {
                mc.authenticateSectorWithKeyA(sector, auth.keyABytes)
            } else if (!auth.activeIsKeyB && auth.keyBBytes != null) {
                mc.authenticateSectorWithKeyB(sector, auth.keyBBytes)
            } else {
                false
            }
            if (switched) auth.activeIsKeyB = !auth.activeIsKeyB
            switched
        } catch (e: TagLostException) {
            throw e
        } catch (e: Exception) {
            Log.w(TAG, "Sector $sector alternate key auth failed: ${e.message}", e)
            false
        }
    }

    private fun authSector(mc: MifareClassic, sector: Int, keys: List<ByteArray>): SectorAuthInfo {
        var foundA = ""
        var foundABytes: ByteArray? = null
        var foundB = ""
        var foundBBytes: ByteArray? = null

        for (k in keys) {
            try {
                if (mc.authenticateSectorWithKeyA(sector, k)) {
                    foundA = NdefCodec.bytesToHex(k, "")
                    foundABytes = k
                    break
                }
            } catch (e: TagLostException) {
                throw e
            } catch (e: Exception) {
                Log.w(TAG, "Sector $sector KeyA auth exception: ${e.message}", e)
            }
        }

        // Always probe KeyB even after KeyA succeeds so sector trailer export preserves both keys
        var lastAuthWasBSuccess = false
        for (k in keys) {
            try {
                if (mc.authenticateSectorWithKeyB(sector, k)) {
                    foundB = NdefCodec.bytesToHex(k, "")
                    foundBBytes = k
                    lastAuthWasBSuccess = true
                    break
                }
            } catch (e: TagLostException) {
                throw e
            } catch (e: Exception) {
                Log.w(TAG, "Sector $sector KeyB auth exception: ${e.message}", e)
            }
        }

        // Re-authenticate with a working key if trailing KeyB probes dropped chip auth state
        if (!lastAuthWasBSuccess && foundABytes != null) {
            try {
                mc.authenticateSectorWithKeyA(sector, foundABytes)
            } catch (e: TagLostException) {
                throw e
            } catch (e: Exception) {
                Log.w(TAG, "Sector $sector KeyA re-auth failed: ${e.message}", e)
            }
        }

        return SectorAuthInfo(
            ok = foundA.isNotEmpty() || foundB.isNotEmpty(),
            foundA = foundA,
            foundB = foundB,
            keyABytes = foundABytes,
            keyBBytes = foundBBytes,
            activeIsKeyB = lastAuthWasBSuccess,
        )
    }

    fun readDump(tag: Tag, extraKeysText: String = "", savedDictKeys: List<String> = emptyList(), useDefaults: Boolean = true): JSONObject {
        val mc = MifareClassic.get(tag)
            ?: return fail("该卡片不是 MIFARE Classic (M1) 或当前手机 NFC 芯片不支持 M1 接口")
        val uidHex = NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":")
        var sakHex = ""
        var atqaHex = ""
        try {
            val nfcA = NfcA.get(tag)
            if (nfcA != null) {
                sakHex = String.format("%02X", nfcA.sak.toInt() and 0xFF)
                atqaHex = NdefCodec.bytesToHex(nfcA.atqa, "")
            }
        } catch (e: Exception) {
            Log.w(TAG, "Failed to read M1 NfcA SAK/ATQA", e)
        }
        val keys = parseKeys(extraKeysText, savedDictKeys, useDefaults)

        return try {
            mc.connect()
            mc.timeout = 1200
            val sectorCount = mc.sectorCount
            val totalBlocks = mc.blockCount
            val sizeBytes = mc.size
            val sectorsArr = JSONArray()
            val rawOut = ByteArrayOutputStream(sizeBytes)
            var unlockedSectors = 0
            var unreadBlocks = 0

            for (sec in 0 until sectorCount) {
                val firstBlock = mc.sectorToBlock(sec)
                val blocksInSector = mc.getBlockCountInSector(sec)
                val auth = authSector(mc, sec, keys)
                val ok = auth.ok
                val keyA = auth.foundA
                val keyB = auth.foundB
                val blocksArr = JSONArray()

                if (ok) {
                    unlockedSectors += 1
                    for (b in 0 until blocksInSector) {
                        val absBlock = firstBlock + b
                        val data = try {
                            mc.readBlock(absBlock)
                        } catch (e: TagLostException) {
                            throw e
                        } catch (e: Exception) {
                            if (switchAlternateSectorKey(mc, sec, auth)) {
                                try {
                                    mc.readBlock(absBlock)
                                } catch (e2: TagLostException) {
                                    throw e2
                                } catch (e2: Exception) {
                                    Log.w(TAG, "Read block $absBlock retry failed: ${e2.message}", e2)
                                    null
                                }
                            } else {
                                Log.w(TAG, "Read block $absBlock failed: ${e.message}", e)
                                null
                            }
                        }
                        val blockReadOk = data != null && data.size >= 16
                        if (!blockReadOk) unreadBlocks += 1
                        val fixed = if (data != null && data.size >= 16) data.copyOf(16) else ByteArray(16)
                        // Replace concealed key A/B bytes in sector trailer with actual authenticated key for valid .mfd export
                        if (blockReadOk && b == blocksInSector - 1) {
                            if (keyA.length == 12) {
                                for (i in 0 until 6) fixed[i] = keyA.substring(i * 2, i * 2 + 2).toInt(16).toByte()
                            }
                            if (keyB.length == 12) {
                                for (i in 0 until 6) fixed[10 + i] = keyB.substring(i * 2, i * 2 + 2).toInt(16).toByte()
                            }
                        }
                        rawOut.write(fixed)
                        blocksArr.put(JSONObject().apply {
                            put("block", absBlock)
                            put("hex", if (blockReadOk) NdefCodec.bytesToHex(fixed, " ") else "UNREADABLE")
                            put("unread", !blockReadOk)
                            put("isTrailer", b == blocksInSector - 1)
                        })
                    }
                } else {
                    unreadBlocks += blocksInSector
                    for (b in 0 until blocksInSector) {
                        rawOut.write(ByteArray(16))
                        blocksArr.put(JSONObject().apply {
                            put("block", firstBlock + b)
                            put("hex", "ENCRYPTED")
                            put("unread", true)
                            put("isTrailer", b == blocksInSector - 1)
                        })
                    }
                }

                sectorsArr.put(JSONObject().apply {
                    put("sector", sec)
                    put("unlocked", ok)
                    put("keyA", keyA)
                    put("keyB", keyB)
                    put("blocks", blocksArr)
                })
            }

            val dumpBytes = rawOut.toByteArray()
            val dumpB64 = Base64.encodeToString(dumpBytes, Base64.NO_WRAP)
            JSONObject().apply {
                put("ok", true)
                put("tool", "m1_read")
                put("uid", uidHex)
                put("sak", sakHex)
                put("atqa", atqaHex)
                put("size", sizeBytes)
                put("sectorCount", sectorCount)
                put("blockCount", totalBlocks)
                put("unlockedSectors", unlockedSectors)
                put("unreadBlocks", unreadBlocks)
                put("sectors", sectorsArr)
                put("dumpBase64", dumpB64)
                put(
                    "message",
                    "已读取 M1 ${sizeBytes}B：成功解密 $unlockedSectors / $sectorCount 个扇区" +
                        if (unreadBlocks > 0) "（$unreadBlocks 个未解密/读取失败块已标注）" else ""
                )
            }
        } catch (e: Exception) {
            fail("读取 M1 扇区失败：${e.message ?: "卡片移开过快或不支持"}")
        } finally {
            try { mc.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
        }
    }

    fun writeCuidBlock0(tag: Tag, newUidHex: String, extraKeysText: String = "", savedDictKeys: List<String> = emptyList(), useDefaults: Boolean = true): JSONObject {
        val uidBytes = NdefCodec.parseHexUid(newUidHex)
            ?: return fail("请输入 4 字节（8 位）十六进制 UID，例如 A1:B2:C3:D4")
        if (uidBytes.size != 4) {
            return fail("M1 CUID 0 块仅支持 4 字节（8 位）卡号")
        }
        val mc = MifareClassic.get(tag)
            ?: return fail("目标卡不是 MIFARE Classic / CUID 卡")
        val keys = parseKeys(extraKeysText, savedDictKeys, useDefaults)

        return try {
            mc.connect()
            mc.timeout = 1400
            val auth0 = authSector(mc, 0, keys)
            if (!auth0.ok) return fail("目标卡 0 扇区密钥认证失败（若是加密卡请先补充密钥）")

            val orig0 = try {
                mc.readBlock(0)
            } catch (e: TagLostException) {
                throw e
            } catch (_: Exception) {
                if (switchAlternateSectorKey(mc, 0, auth0)) {
                    try {
                        mc.readBlock(0)
                    } catch (e2: TagLostException) {
                        throw e2
                    } catch (_: Exception) {
                        byteArrayOf(0, 0, 0, 0, 0, 0x08, 0x04, 0x00, 0x62, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69)
                    }
                } else {
                    byteArrayOf(0, 0, 0, 0, 0, 0x08, 0x04, 0x00, 0x62, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69)
                }
            }
            val block0 = if (orig0.size >= 16) orig0.copyOf(16) else ByteArray(16)
            block0[0] = uidBytes[0]
            block0[1] = uidBytes[1]
            block0[2] = uidBytes[2]
            block0[3] = uidBytes[3]
            // ISO14443A 4-byte UID BCC = XOR of UID0..UID3
            block0[4] = (uidBytes[0].toInt() xor uidBytes[1].toInt() xor uidBytes[2].toInt() xor uidBytes[3].toInt()).toByte()
            if (block0[5].toInt() == 0 && block0[6].toInt() == 0) {
                block0[5] = 0x08
                block0[6] = 0x04
                block0[7] = 0x00
            }

            try {
                mc.writeBlock(0, block0)
            } catch (e: Exception) {
                if (switchAlternateSectorKey(mc, 0, auth0)) {
                    mc.writeBlock(0, block0)
                } else {
                    throw e
                }
            }
            val verify = try { mc.readBlock(0) } catch (_: Exception) { null }
            val matched = verify != null && verify.size >= 5 &&
                verify[0] == block0[0] && verify[1] == block0[1] &&
                verify[2] == block0[2] && verify[3] == block0[3] && verify[4] == block0[4]

            if (!matched) {
                return fail("0 块写入未生效：请确认目标卡为可写 0 块的 CUID / FUID (Gen2) 空白卡")
            }

            val formattedUid = NdefCodec.bytesToHex(uidBytes, ":")
            JSONObject().apply {
                put("ok", true)
                put("tool", "m1_write_cuid")
                put("uid", formattedUid)
                put("block0", NdefCodec.bytesToHex(block0, " "))
                put("message", "CUID 0 块写入并校验成功！新卡号：$formattedUid")
            }
        } catch (e: Exception) {
            fail("CUID 0 块写入失败：${e.message ?: "目标卡可能不是 CUID 卡"}")
        } finally {
            try { mc.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
        }
    }

    fun writeDump(tag: Tag, dumpBase64: String, writeBlock0: Boolean, extraKeysText: String = "", savedDictKeys: List<String> = emptyList(), useDefaults: Boolean = true): JSONObject {
        val dump = try {
            Base64.decode(dumpBase64, Base64.DEFAULT)
        } catch (_: Exception) {
            return fail("Dump 数据 Base64 无效")
        }
        if (dump.size < 1024 || dump.size % 16 != 0) {
            return fail("无效的 M1 Dump 大小（${dump.size} B，标准 M1 1K 为 1024 B）")
        }
        val mc = MifareClassic.get(tag)
            ?: return fail("目标卡不是 MIFARE Classic 卡")
        val keys = parseKeys(extraKeysText, savedDictKeys, useDefaults)

        return try {
            mc.connect()
            mc.timeout = 1400
            val maxBlocks = minOf(mc.blockCount, dump.size / 16)
            var written = 0
            var skipped = 0
            var failed = 0

            for (sec in 0 until mc.sectorCount) {
                val firstBlock = mc.sectorToBlock(sec)
                if (firstBlock >= maxBlocks) break
                val blocksInSec = mc.getBlockCountInSector(sec)
                val auth = authSector(mc, sec, keys)
                if (!auth.ok) {
                    failed += blocksInSec
                    continue
                }
                for (b in 0 until blocksInSec) {
                    val absBlock = firstBlock + b
                    if (absBlock >= maxBlocks) break
                    // Skip sector trailers (keys/access bits) for safety, and skip block 0 unless writeBlock0=true
                    if (b == blocksInSec - 1) {
                        skipped += 1
                        continue
                    }
                    if (absBlock == 0 && !writeBlock0) {
                        skipped += 1
                        continue
                    }
                    val blockData = dump.copyOfRange(absBlock * 16, absBlock * 16 + 16)
                    if (absBlock == 0 && (tag.id?.size ?: 4) == 4 && !isValidBlock0Bcc(blockData)) {
                        return fail("Dump 第 0 块 4 字节 UID BCC 校验无效，已拦截写入以防锁死一次性 FUID 卡")
                    }
                    try {
                        mc.writeBlock(absBlock, blockData)
                        written += 1
                    } catch (e: TagLostException) {
                        throw e
                    } catch (e: Exception) {
                        if (switchAlternateSectorKey(mc, sec, auth)) {
                            try {
                                mc.writeBlock(absBlock, blockData)
                                written += 1
                            } catch (e2: TagLostException) {
                                throw e2
                            } catch (e2: Exception) {
                                Log.w(TAG, "Write block $absBlock retry failed: ${e2.message}", e2)
                                failed += 1
                            }
                        } else {
                            Log.w(TAG, "Write block $absBlock failed: ${e.message}", e)
                            failed += 1
                        }
                    }
                }
            }

            JSONObject().apply {
                put("ok", written > 0 && failed == 0)
                put("partial", written > 0 && failed > 0)
                put("tool", "m1_write_dump")
                put("written", written)
                put("skipped", skipped)
                put("failed", failed)
                put("message", "M1 写入完成：成功 $written 块，跳过 $skipped 块，失败 $failed 块")
            }
        } catch (e: Exception) {
            fail("写入 M1 Dump 失败：${e.message ?: "贴纸移开过快"}")
        } finally {
            try { mc.close() } catch (_: Exception) { /* close() cleanup: ignore disconnect error */ }
        }
    }

    private fun fail(msg: String): JSONObject = JSONObject().apply {
        put("ok", false)
        put("message", msg)
    }
}
