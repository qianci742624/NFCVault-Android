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
    internal const val MAX_SECTOR_KEY_TRIES = 64
    internal const val AUTH_SECTOR_TIMEOUT_MS = 2500L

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
            val clean = NdefHceService.parseStrictHexBytesString(raw) ?: return
            if (clean.length == 12 && seen.add(clean)) {
                list.add(HexUtils.hexToBytes(clean))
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

    internal fun buildReadDumpResult(
        uidHex: String,
        sakHex: String,
        atqaHex: String,
        sizeBytes: Int,
        sectorCount: Int,
        totalBlocks: Int,
        unlockedSectors: Int,
        unreadBlocks: Int,
        limitedSectors: Int,
        sectorsArr: JSONArray,
        dumpBytes: ByteArray,
    ): JSONObject {
        val complete = unreadBlocks == 0
        val dumpB64 = if (complete) java.util.Base64.getEncoder().encodeToString(dumpBytes) else ""
        val limitSuffix = if (limitedSectors > 0) "（$limitedSectors 个扇区已达单扇区试错上限）" else ""
        val msg = if (complete) {
            "已读取 M1 ${sizeBytes}B：成功解密 $unlockedSectors / $sectorCount 个扇区$limitSuffix"
        } else {
            "部分读取 M1 ${sizeBytes}B：成功解密 $unlockedSectors / $sectorCount 个扇区，缺失 $unreadBlocks 块（已禁止导出完整备份与回写，以防零值覆盖目标卡）$limitSuffix"
        }
        return JSONObject().apply {
            put("ok", complete)
            put("complete", complete)
            put("partial", !complete)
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
            put("message", msg)
        }
    }

    internal fun validateDumpCapacity(dumpSize: Int, cardSize: Int, cardSectors: Int = 0): String? {
        if (dumpSize != cardSize) {
            val secNote = if (cardSectors > 0) "，${cardSectors} 扇区" else ""
            return "Dump 容量（${dumpSize} B）与目标卡容量（${cardSize} B$secNote）不匹配，已拒绝写入以防截断损坏"
        }
        return null
    }

    internal fun extractDumpSectorTrailerKeys(dump: ByteArray, trailerBlockIndex: Int): List<ByteArray> {
        val off = trailerBlockIndex * 16
        if (off < 0 || off + 16 > dump.size) return emptyList()
        val keyA = dump.copyOfRange(off, off + 6)
        val keyB = dump.copyOfRange(off + 10, off + 16)
        val out = mutableListOf<ByteArray>()
        out.add(keyA)
        if (!keyB.contentEquals(keyA)) out.add(keyB)
        return out
    }

    private fun mergeSectorKeys(priorityKeys: List<ByteArray>, baseKeys: List<ByteArray>): List<ByteArray> {
        if (priorityKeys.isEmpty()) return baseKeys
        val merged = mutableListOf<ByteArray>()
        val seen = HashSet<String>()
        for (k in priorityKeys) {
            if (k.size == 6 && seen.add(NdefCodec.bytesToHex(k, ""))) merged.add(k)
        }
        for (k in baseKeys) {
            if (k.size == 6 && seen.add(NdefCodec.bytesToHex(k, ""))) merged.add(k)
        }
        return merged
    }

    private data class SectorAuthInfo(
        val ok: Boolean,
        var foundA: String,
        var foundB: String,
        var keyABytes: ByteArray?,
        var keyBBytes: ByteArray?,
        var activeIsKeyB: Boolean,
        var keyBProbed: Boolean,
        var hitKeyLimit: Boolean = false,
    )

    private fun probeKeyB(
        mc: MifareClassic,
        sector: Int,
        keys: List<ByteArray>,
        deadlineNs: Long,
        maxTries: Int = MAX_SECTOR_KEY_TRIES,
    ): ByteArray? {
        var tries = 0
        for (k in keys) {
            if (tries >= maxTries || System.nanoTime() > deadlineNs) {
                Log.w(TAG, "Sector $sector KeyB probe stopped at limit (tries=$tries)")
                break
            }
            tries += 1
            try {
                if (mc.authenticateSectorWithKeyB(sector, k)) {
                    return k
                }
            } catch (e: TagLostException) {
                throw e
            } catch (e: Exception) {
                Log.w(TAG, "Sector $sector KeyB auth exception: ${e.message}", e)
            }
        }
        return null
    }

    private fun switchAlternateSectorKey(
        mc: MifareClassic,
        sector: Int,
        auth: SectorAuthInfo,
        keys: List<ByteArray>,
    ): Boolean {
        return try {
            if (auth.activeIsKeyB && auth.keyABytes != null) {
                val ok = mc.authenticateSectorWithKeyA(sector, auth.keyABytes)
                if (ok) auth.activeIsKeyB = false
                ok
            } else if (!auth.activeIsKeyB) {
                if (auth.keyBBytes != null) {
                    val ok = mc.authenticateSectorWithKeyB(sector, auth.keyBBytes)
                    if (ok) auth.activeIsKeyB = true
                    ok
                } else if (!auth.keyBProbed) {
                    auth.keyBProbed = true
                    val deadlineNs = System.nanoTime() + AUTH_SECTOR_TIMEOUT_MS * 1_000_000L
                    val kb = probeKeyB(mc, sector, keys, deadlineNs)
                    if (kb != null) {
                        auth.keyBBytes = kb
                        auth.foundB = NdefCodec.bytesToHex(kb, "")
                        auth.activeIsKeyB = true
                        true
                    } else {
                        if (auth.keyABytes != null) {
                            try {
                                mc.authenticateSectorWithKeyA(sector, auth.keyABytes)
                            } catch (e: TagLostException) {
                                throw e
                            } catch (e: Exception) {
                                Log.w(TAG, "Sector $sector KeyA re-auth after KeyB miss failed: ${e.message}", e)
                            }
                        }
                        false
                    }
                } else {
                    false
                }
            } else {
                false
            }
        } catch (e: TagLostException) {
            throw e
        } catch (e: Exception) {
            Log.w(TAG, "Sector $sector alternate key auth failed: ${e.message}", e)
            false
        }
    }

    /**
     * Authenticates a MIFARE Classic sector with bounded dictionary tries and per-sector deadline.
     * When KeyA succeeds, skips redundant full KeyB probing; KeyB is probed only if KeyA fails
     * or lazily via switchAlternateSectorKey() when a block read/write requires KeyB permissions.
     */
    private fun authSector(
        mc: MifareClassic,
        sector: Int,
        keys: List<ByteArray>,
        maxTries: Int = MAX_SECTOR_KEY_TRIES,
        timeoutMs: Long = AUTH_SECTOR_TIMEOUT_MS,
    ): SectorAuthInfo {
        val deadlineNs = System.nanoTime() + timeoutMs * 1_000_000L
        var foundA = ""
        var foundABytes: ByteArray? = null
        var tries = 0
        var hitLimit = false

        for (k in keys) {
            if (tries >= maxTries || System.nanoTime() > deadlineNs) {
                hitLimit = true
                Log.w(TAG, "Sector $sector KeyA probe stopped at limit (tries=$tries)")
                break
            }
            tries += 1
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

        if (foundABytes != null) {
            return SectorAuthInfo(
                ok = true,
                foundA = foundA,
                foundB = "",
                keyABytes = foundABytes,
                keyBBytes = null,
                activeIsKeyB = false,
                keyBProbed = false,
            )
        }

        val remainingTries = (maxTries - tries).coerceAtLeast(1)
        val foundBBytes = probeKeyB(mc, sector, keys, deadlineNs, remainingTries)
        val foundB = if (foundBBytes != null) NdefCodec.bytesToHex(foundBBytes, "") else ""

        if (foundBBytes == null && keys.size > maxTries) hitLimit = true
        return SectorAuthInfo(
            ok = foundBBytes != null,
            foundA = "",
            foundB = foundB,
            keyABytes = null,
            keyBBytes = foundBBytes,
            activeIsKeyB = foundBBytes != null,
            keyBProbed = true,
            hitKeyLimit = hitLimit,
        )
    }

    private fun readNfcASakAtqa(tag: Tag): Pair<String, String> {
        return try {
            val nfcA = NfcA.get(tag)
            if (nfcA != null) {
                String.format("%02X", nfcA.sak.toInt() and 0xFF) to NdefCodec.bytesToHex(nfcA.atqa, "")
            } else "" to ""
        } catch (e: Exception) {
            Log.w(TAG, "Failed to read M1 NfcA SAK/ATQA", e)
            "" to ""
        }
    }

    private fun readM1BlockWithRetry(
        mc: MifareClassic,
        sec: Int,
        absBlock: Int,
        auth: SectorAuthResult,
        keys: List<ByteArray>,
    ): ByteArray? {
        return try {
            mc.readBlock(absBlock)
        } catch (e: TagLostException) {
            throw e
        } catch (e: Exception) {
            if (!switchAlternateSectorKey(mc, sec, auth, keys)) {
                Log.w(TAG, "Read block $absBlock failed: ${e.message}", e)
                return null
            }
            try {
                mc.readBlock(absBlock)
            } catch (e2: TagLostException) {
                throw e2
            } catch (e2: Exception) {
                Log.w(TAG, "Read block $absBlock retry failed: ${e2.message}", e2)
                null
            }
        }
    }

    private fun readUnlockedSectorBlocks(
        mc: MifareClassic,
        sec: Int,
        firstBlock: Int,
        blocksInSector: Int,
        auth: SectorAuthResult,
        keys: List<ByteArray>,
        rawOut: ByteArrayOutputStream,
    ): Pair<JSONArray, Int> {
        val blocksArr = JSONArray()
        var unreadCount = 0
        for (b in 0 until blocksInSector) {
            val absBlock = firstBlock + b
            val data = readM1BlockWithRetry(mc, sec, absBlock, auth, keys)
            val blockReadOk = data != null && data.size >= 16
            if (!blockReadOk) unreadCount += 1
            val fixed = if (blockReadOk && data != null) data.copyOf(16) else ByteArray(16)
            // Replace concealed key A/B bytes in sector trailer with actual authenticated key for valid .mfd export
            if (blockReadOk && b == blocksInSector - 1) {
                if (auth.foundA.length == 12) System.arraycopy(HexUtils.hexToBytes(auth.foundA), 0, fixed, 0, 6)
                if (auth.foundB.length == 12) System.arraycopy(HexUtils.hexToBytes(auth.foundB), 0, fixed, 10, 6)
            }
            rawOut.write(fixed)
            blocksArr.put(JSONObject().apply {
                put("block", absBlock)
                put("hex", if (blockReadOk) NdefCodec.bytesToHex(fixed, " ") else "UNREADABLE")
                put("unread", !blockReadOk)
                put("isTrailer", b == blocksInSector - 1)
            })
        }
        return blocksArr to unreadCount
    }

    private fun buildEncryptedSectorBlocks(firstBlock: Int, blocksInSector: Int, rawOut: ByteArrayOutputStream): JSONArray {
        val blocksArr = JSONArray()
        for (b in 0 until blocksInSector) {
            rawOut.write(ByteArray(16))
            blocksArr.put(JSONObject().apply {
                put("block", firstBlock + b)
                put("hex", "ENCRYPTED")
                put("unread", true)
                put("isTrailer", b == blocksInSector - 1)
            })
        }
        return blocksArr
    }

    fun readDump(tag: Tag, extraKeysText: String = "", savedDictKeys: List<String> = emptyList(), useDefaults: Boolean = true): JSONObject {
        val mc = MifareClassic.get(tag)
            ?: return fail("该卡片不是 MIFARE Classic (M1) 或当前手机 NFC 芯片不支持 M1 接口")
        val uidHex = NdefCodec.bytesToHex(tag.id ?: ByteArray(0), ":")
        val (sakHex, atqaHex) = readNfcASakAtqa(tag)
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
            var limitedSectors = 0

            for (sec in 0 until sectorCount) {
                val firstBlock = mc.sectorToBlock(sec)
                val blocksInSector = mc.getBlockCountInSector(sec)
                val auth = authSector(mc, sec, keys)
                if (auth.hitKeyLimit) limitedSectors += 1
                val blocksArr = if (auth.ok) {
                    unlockedSectors += 1
                    val (arr, missed) = readUnlockedSectorBlocks(mc, sec, firstBlock, blocksInSector, auth, keys, rawOut)
                    unreadBlocks += missed
                    arr
                } else {
                    unreadBlocks += blocksInSector
                    buildEncryptedSectorBlocks(firstBlock, blocksInSector, rawOut)
                }
                sectorsArr.put(JSONObject().apply {
                    put("sector", sec)
                    put("unlocked", auth.ok)
                    put("keyA", auth.foundA)
                    put("keyB", auth.foundB)
                    put("blocks", blocksArr)
                })
            }

            buildReadDumpResult(
                uidHex = uidHex,
                sakHex = sakHex,
                atqaHex = atqaHex,
                sizeBytes = sizeBytes,
                sectorCount = sectorCount,
                totalBlocks = totalBlocks,
                unlockedSectors = unlockedSectors,
                unreadBlocks = unreadBlocks,
                limitedSectors = limitedSectors,
                sectorsArr = sectorsArr,
                dumpBytes = rawOut.toByteArray(),
            )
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
                if (switchAlternateSectorKey(mc, 0, auth0, keys)) {
                    try {
                        mc.readBlock(0)
                    } catch (e2: TagLostException) {
                        throw e2
                    } catch (_: Exception) {
                        null
                    }
                } else {
                    null
                }
            }
            if (orig0 == null || orig0.size < 16) {
                return fail("无法读取目标卡第 0 块原始厂商字节，已中止写入以防损坏卡片")
            }
            val block0 = orig0.copyOf(16)
            block0[0] = uidBytes[0]
            block0[1] = uidBytes[1]
            block0[2] = uidBytes[2]
            block0[3] = uidBytes[3]
            // ISO14443A 4-byte UID BCC = XOR of UID0..UID3
            block0[4] = (uidBytes[0].toInt() xor uidBytes[1].toInt() xor uidBytes[2].toInt() xor uidBytes[3].toInt()).toByte()

            try {
                mc.writeBlock(0, block0)
            } catch (e: TagLostException) {
                throw e
            } catch (e: Exception) {
                if (switchAlternateSectorKey(mc, 0, auth0, keys)) {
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
            val capErr = validateDumpCapacity(dump.size, mc.size, mc.sectorCount)
            if (capErr != null) {
                return fail(capErr)
            }
            val maxBlocks = mc.blockCount
            var written = 0
            var skipped = 0
            var failed = 0

            for (sec in 0 until mc.sectorCount) {
                val firstBlock = mc.sectorToBlock(sec)
                if (firstBlock >= maxBlocks) break
                val blocksInSec = mc.getBlockCountInSector(sec)
                val trailerBlock = firstBlock + blocksInSec - 1
                val trailerKeys = extractDumpSectorTrailerKeys(dump, trailerBlock)
                val sectorKeys = mergeSectorKeys(trailerKeys, keys)
                val auth = authSector(mc, sec, sectorKeys)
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
                        if (switchAlternateSectorKey(mc, sec, auth, sectorKeys)) {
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

    private fun fail(msg: String): JSONObject = HexUtils.failJson(msg)
}
