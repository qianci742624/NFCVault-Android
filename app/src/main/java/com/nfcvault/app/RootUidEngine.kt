package com.nfcvault.app

import android.util.Log
import android.os.Build
import android.content.Context
import android.nfc.NfcAdapter
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * Root Static UID Engine tuned for Xiaomi / Redmi HyperOS (NXP SN110/SN220/PN557 controllers).
 * Uses non-destructive `mount --bind` + SELinux context preservation so /vendor & /odm
 * read-only partitions are never modified permanently; reboot or Restore cleanly reverts all state.
 */
class RootUidEngine(private val context: Context, private val store: VaultStore) {

    data class ShellResult(val exitCode: Int, val stdout: String, val stderr: String)

    private val backupDir = File(context.filesDir, "nfc_conf_backups").apply { mkdirs() }
    @Volatile private var cachedHasRoot: Boolean? = null
    @Volatile private var cachedRecommendedPath: String = ""

    fun invalidateCache() {
        cachedHasRoot = null
        cachedRecommendedPath = ""
    }

    private fun resolveTargetPathFast(logs: MutableList<String>): Pair<Boolean, String> {
        if (cachedHasRoot == true) {
            val preferred = store.getPreferredConfigPath()
            if (isValidConfigPath(preferred)) {
                logs.add("复用已缓存 Root 状态与偏好配置路径")
                return true to preferred
            }
            val rec = cachedRecommendedPath
            if (isValidConfigPath(rec)) {
                logs.add("复用已缓存 Root 状态与推荐配置路径")
                return true to rec
            }
            val activeTarget = store.getActiveRootTargetPath()
            if (isValidConfigPath(activeTarget)) {
                logs.add("复用当前活跃 Root 配置路径")
                return true to activeTarget
            }
        }
        val env = probeEnvironment()
        return env.optBoolean("hasRoot") to env.optString("selectedPath")
    }

    private fun runSu(script: String, timeoutSec: Long = 15): ShellResult {
        return try {
            val process = ProcessBuilder("su", "-c", "sh")
                .redirectErrorStream(false)
                .start()
            val outBuf = StringBuffer()
            val errBuf = StringBuffer()
            val tOut = Thread({
                try {
                    BufferedReader(InputStreamReader(process.inputStream)).useLines { lines ->
                        lines.forEach { line ->
                            if (outBuf.length < MAX_SU_OUTPUT_CHARS) {
                                val remain = MAX_SU_OUTPUT_CHARS - outBuf.length
                                outBuf.append(line.take(remain)).append('\n')
                            }
                        }
                    }
                } catch (_: Exception) {
                    /* stream closed on timeout or destroy */
                }
            }, "nfcvault-su-out").apply { isDaemon = true }
            val tErr = Thread({
                try {
                    BufferedReader(InputStreamReader(process.errorStream)).useLines { lines ->
                        lines.forEach { line ->
                            if (errBuf.length < MAX_SU_OUTPUT_CHARS) {
                                val remain = MAX_SU_OUTPUT_CHARS - errBuf.length
                                errBuf.append(line.take(remain)).append('\n')
                            }
                        }
                    }
                } catch (_: Exception) {
                    /* stream closed on timeout or destroy */
                }
            }, "nfcvault-su-err").apply { isDaemon = true }
            tOut.start()
            tErr.start()
            process.outputStream.bufferedWriter().use { writer ->
                writer.write(script)
                writer.write("\nexit\n")
                writer.flush()
            }
            val finished = process.waitFor(timeoutSec, TimeUnit.SECONDS)
            if (!finished) {
                process.destroyForcibly()
                tOut.interrupt()
                tErr.interrupt()
                return ShellResult(-1, outBuf.toString().trim(), "Root 命令执行超时")
            }
            tOut.join(1000)
            tErr.join(1000)
            ShellResult(process.exitValue(), outBuf.toString().trim(), errBuf.toString().trim())
        } catch (e: Exception) {
            ShellResult(-1, "", e.message ?: "无法调用 su")
        }
    }

    fun probeEnvironment(): JSONObject {
        val probeScript = """
            ID_OUT=${'$'}(id 2>/dev/null || true)
            echo "ID:${'$'}ID_OUT"
            SKU1=${'$'}(getprop ro.boot.product.hardware.sku 2>/dev/null || true)
            SKU2=${'$'}(getprop ro.product.device 2>/dev/null || true)
            SKU3=${'$'}(getprop ro.vendor.nfc.chip_type 2>/dev/null || true)
            echo "SKU:${'$'}SKU1 ${'$'}SKU2 ${'$'}SKU3"
            for d in /odm/etc /vendor/etc /product/etc /system_ext/etc /system/etc; do
              [ -d "${'$'}d" ] && find "${'$'}d" -maxdepth 3 -type f -name "*libnfc*.conf" 2>/dev/null
            done | sort -u | while IFS= read -r p; do
              [ -n "${'$'}p" ] || continue
              if grep -Eq '^[[:space:]]*NXP_CORE_CONF[[:space:]]*=' "${'$'}p" 2>/dev/null; then
                echo "CONF:2:${'$'}p"
              elif grep -Eq '^[[:space:]]*NXP_[A-Z0-9_]+[[:space:]]*=' "${'$'}p" 2>/dev/null; then
                echo "CONF:1:${'$'}p"
              else
                echo "CONF:0:${'$'}p"
              fi
            done
        """.trimIndent()
        val probeRes = runSu(probeScript, 8)
        val lines = probeRes.stdout.lines()
        val idLine = lines.firstOrNull { it.startsWith("ID:") }?.removePrefix("ID:")?.trim().orEmpty()
        val hasRoot = probeRes.exitCode == 0 && idLine.contains("uid=0")

        val configs = JSONArray()
        var recommended = ""
        val logs = mutableListOf<String>()

        if (hasRoot) {
            logs.add("Root: ${idLine.ifEmpty { "uid=0" }}")
            val skuLine = lines.firstOrNull { it.startsWith("SKU:") }?.removePrefix("SKU:")?.trim().orEmpty()
            if (skuLine.isNotEmpty()) {
                logs.add("设备属性: $skuLine")
            }

            val scored = mutableListOf<Pair<Int, String>>()
            var discoveredCount = 0
            for (line in lines) {
                if (!line.startsWith("CONF:")) continue
                val rest = line.removePrefix("CONF:")
                val sep = rest.indexOf(':')
                if (sep <= 0) continue
                val flag = rest.substring(0, sep)
                val hasNxpCore = flag == "2"
                val hasNxpKeys = flag == "2" || flag == "1"
                val path = rest.substring(sep + 1).trim()
                if (!isValidConfigPath(path)) continue
                discoveredCount += 1
                configs.put(JSONObject().apply {
                    put("path", path)
                    put("hasNxpCore", hasNxpCore)
                    put("hasNxpKeys", hasNxpKeys)
                })

                var score = 0
                if (hasNxpCore) score += 120
                else if (hasNxpKeys) score += 60
                if (path.startsWith("/odm/etc/")) score += 40
                else if (path.startsWith("/vendor/etc/")) score += 30
                if (path.endsWith("libnfc-nxp.conf")) score += 20
                else if (path.contains("nxp")) score += 10
                scored.add(score to path)
            }

            recommended = scored.maxByOrNull { it.first }?.second ?: ""
            logs.add("扫描到 $discoveredCount 个 NFC 配置文件，推荐: ${recommended.ifEmpty { "未检测到 NXP_CORE_CONF" }}")
        } else {
            logs.add("未获取到 Root 权限（请在 Magisk / KernelSU / APatch 授权）")
        }

        cachedHasRoot = hasRoot
        cachedRecommendedPath = recommended

        val preferred = store.getPreferredConfigPath()
        val validPreferred = if (isValidConfigPath(preferred)) preferred else ""
        val effectiveTarget = if (validPreferred.isNotEmpty()) validPreferred else recommended

        return JSONObject().apply {
            put("hasRoot", hasRoot)
            put("configs", configs)
            put("recommendedPath", recommended)
            put("selectedPath", effectiveTarget)
            put("activeRootUid", store.getActiveRootUid())
            put("activeRootCardId", store.getActiveRootCardId())
            put("activeRootTarget", store.getActiveRootTargetPath())
            put("syncSak", store.getSyncSakEnabled())
            put("syncFullRf", store.getSyncFullRfEnabled())
            put("log", logs.joinToString("\n"))
        }
    }

    fun applyStaticUid(
        cardId: String,
        uidInput: String,
        sakHex: String = "",
        atqaHex: String = "",
        atsHex: String = ""
    ): JSONObject {
        return synchronized(suMountLock) {
            applyStaticUidLocked(cardId, uidInput, sakHex, atqaHex, atsHex)
        }
    }

    private data class ParsedRfOverrides(
        val sakByte: Byte?,
        val atqaBytes: ByteArray?,
        val atsBytes: ByteArray?,
        val error: String? = null,
    )

    private fun parseOptionalRfOverrides(
        sakHex: String,
        atqaHex: String,
        atsHex: String,
    ): ParsedRfOverrides {
        val syncSak = store.getSyncSakEnabled()
        val syncFullRf = store.getSyncFullRfEnabled()
        val sakByte: Byte? = if ((syncSak || syncFullRf) && sakHex.trim().isNotEmpty()) {
            val cleanSak = NdefHceService.parseStrictHexBytesString(sakHex)
                ?: return ParsedRfOverrides(null, null, null, "SAK 格式无效（仅支持 1 字节十六进制，如 08）")
            if (cleanSak.length != 2) {
                return ParsedRfOverrides(null, null, null, "SAK 长度无效（需为 2 位十六进制，如 08）")
            }
            cleanSak.toInt(16).toByte()
        } else null

        val atqaBytes: ByteArray? = if (syncFullRf && atqaHex.trim().isNotEmpty()) {
            val cleanAtqa = NdefHceService.parseStrictHexBytesString(atqaHex)
                ?: return ParsedRfOverrides(null, null, null, "ATQA 格式无效（仅支持 2 字节十六进制，如 0004）")
            if (cleanAtqa.length != 4) {
                return ParsedRfOverrides(null, null, null, "ATQA 长度无效（需为 4 位十六进制，如 0004）")
            }
            HexUtils.hexToBytes(cleanAtqa)
        } else null

        val atsBytes: ByteArray? = if (syncFullRf && atsHex.trim().isNotEmpty()) {
            val cleanAts = NdefHceService.parseStrictHexBytesString(atsHex)
                ?: return ParsedRfOverrides(null, null, null, "ATS 格式无效（仅支持偶数位十六进制字节）")
            if (cleanAts.length > 30) {
                return ParsedRfOverrides(null, null, null, "ATS 长度超过 15 字节上限")
            }
            HexUtils.hexToBytes(cleanAts)
        } else null

        return ParsedRfOverrides(sakByte, atqaBytes, atsBytes)
    }

    private fun loadOrBackupOriginalConfig(
        targetPath: String,
        prevMounted: String,
        logs: MutableList<String>,
    ): Pair<String?, String?> {
        val backupFile = File(backupDir, safeName(targetPath) + ".orig")
        val metaFile = File(backupDir, safeName(targetPath) + ".meta")
        val currentFingerprint = "${Build.FINGERPRINT}|${Build.VERSION.INCREMENTAL}"
        val savedFingerprint = if (metaFile.isFile) {
            try { metaFile.readText(Charsets.UTF_8).trim() } catch (_: Exception) { "" }
        } else ""
        if (backupFile.isFile && savedFingerprint == currentFingerprint) {
            logs.add("读取已保存的原始配置备份（系统指纹匹配）")
            return backupFile.readText(Charsets.UTF_8) to null
        }
        if (backupFile.isFile && savedFingerprint != currentFingerprint) {
            logs.add("检测到系统版本或指纹变化（OTA），重新备份系统原始配置")
        }
        val unmountBeforeCat = if (prevMounted == targetPath) {
            "umount -l ${shellSingleQuote(prevMounted)} 2>/dev/null || true; sleep 0.15; "
        } else ""
        val catRes = runSu("${unmountBeforeCat}cat -- ${shellSingleQuote(targetPath)}", 6)
        if (catRes.exitCode != 0 || catRes.stdout.isEmpty()) {
            invalidateCache()
            return null to "无法读取目标配置文件：$targetPath\n${catRes.stderr}"
        }
        backupFile.writeText(catRes.stdout, Charsets.UTF_8)
        try { metaFile.writeText(currentFingerprint, Charsets.UTF_8) } catch (e: Exception) {
            Log.w(TAG, "Write backup fingerprint meta failed", e)
        }
        logs.add("已自动备份原始配置与系统指纹至私有目录")
        return catRes.stdout to null
    }

    private fun applyStaticUidLocked(
        cardId: String,
        uidInput: String,
        sakHex: String,
        atqaHex: String,
        atsHex: String
    ): JSONObject {
        val uidBytes = NdefCodec.parseHexUid(uidInput)
            ?: return failJson("UID 格式无效，请输入 4、7 或 10 字节（8、14 或 20 位）十六进制卡号。")

        val uidFormatted = NdefCodec.bytesToHex(uidBytes, ":")
        val logs = mutableListOf<String>()
        val (hasRoot, targetPath) = resolveTargetPathFast(logs)
        if (!hasRoot) {
            return failJson("未检测到 Root 权限，请在 Magisk / KernelSU / APatch 授予本应用 su 权限。")
        }
        if (targetPath.isEmpty()) {
            return failJson("未在 /odm/etc 或 /vendor/etc 中找到包含 NXP_CORE_CONF 的 libnfc 配置文件。")
        }
        if (!isValidConfigPath(targetPath)) {
            return failJson("非法的 NFC 配置文件路径，已拒绝执行。")
        }

        logs.add("目标配置: $targetPath")
        logs.add("准备写入 UID: $uidFormatted (${uidBytes.size} 字节)")

        val prevMounted = store.getActiveRootTargetPath()
        if (prevMounted.isNotEmpty() && !isValidConfigPath(prevMounted)) {
            return failJson("检测到非法的已挂载配置路径，已拒绝卸载。")
        }

        val (originalText, loadErr) = loadOrBackupOriginalConfig(targetPath, prevMounted, logs)
        if (originalText == null) return failJson(loadErr ?: "无法读取目标配置文件：$targetPath")

        val rf = parseOptionalRfOverrides(sakHex, atqaHex, atsHex)
        if (rf.error != null) return failJson(rf.error)

        val patchedText = patchNxpCoreConf(originalText, uidBytes, rf.sakByte, rf.atqaBytes, rf.atsBytes, logs)
            ?: return failJson("配置文件中未解析到合法的 NXP 配置或 NXP_CORE_CONF 块，已中止写入。\n" + logs.joinToString("\n"))

        val wasNfcEnabled = NfcAdapter.getDefaultAdapter(context)?.isEnabled != false
        val mountScript = buildApplyMountScript(
            quotedTarget = shellSingleQuote(targetPath),
            quotedPrev = shellSingleQuote(if (prevMounted != targetPath) prevMounted else ""),
            quotedStage = "''",
            restoreNfcOnFail = wasNfcEnabled,
            patchedConfContent = patchedText,
        )
        val res = runSu(mountScript, 18)

        if (res.exitCode != 0 || !res.stdout.contains("BIND_OK")) {
            invalidateCache()
            val rollbackClean = res.stdout.contains("ROLLBACK_MOUNT_CLEAN")
            if (rollbackClean) {
                store.clearActiveRootState()
                logs.add("挂载失败（已确认卸载回滚完成）: ${res.stderr.ifEmpty { res.stdout }}")
                return failJson("Root 挂载或重启 NFC 失败，已自动回滚。\n" + logs.joinToString("\n"))
            }
            logs.add("挂载失败且无法确认挂载点已完全卸载，已保留活跃状态记录以便手动还原: ${res.stderr.ifEmpty { res.stdout }}")
            return failJson("Root 挂载失败且挂载点回滚未确认，请点击「还原默认 NFC」重试。\n" + logs.joinToString("\n"))
        }

        store.setActiveRootState(cardId, uidFormatted, targetPath)
        logs.add("mount --bind 无痕挂载成功，已重启 NFC HAL 与服务")
        return JSONObject().apply {
            put("ok", true)
            put("uid", uidFormatted)
            put("targetPath", targetPath)
            put("message", "已应用静态 UID：$uidFormatted")
            put("log", logs.joinToString("\n"))
        }
    }

    fun restoreDefaultUid(): JSONObject {
        synchronized(suMountLock) {
        val prevTarget = store.getActiveRootTargetPath()
        val target = if (prevTarget.isNotEmpty() && isValidConfigPath(prevTarget)) {
            prevTarget
        } else if (cachedHasRoot == true && isValidConfigPath(cachedRecommendedPath)) {
            cachedRecommendedPath
        } else {
            val env = probeEnvironment()
            if (!env.optBoolean("hasRoot")) {
                return failJson("未检测到 Root 权限。")
            }
            prevTarget.ifEmpty { env.optString("selectedPath") }
        }
        if (target.isNotEmpty() && !isValidConfigPath(target)) {
            return failJson("非法的 NFC 配置文件路径，已拒绝还原。")
        }
        val adapter = NfcAdapter.getDefaultAdapter(context)
        val wasNfcEnabled = adapter?.isEnabled == true
        val quotedTarget = shellSingleQuote(target)
        val script = buildRestoreMountScript(quotedTarget, restoreNfcEnabled = wasNfcEnabled)

        val res = runSu(script, 18)
        val scriptOk = res.stdout.contains("RESTORE_OK")
        val workdirClean = res.stdout.contains("WORKDIR_CLEAN")
        val mountClean = res.stdout.contains("MOUNT_CLEAN")

        var nfcReady = !wasNfcEnabled || adapter == null || adapter.isEnabled
        if (wasNfcEnabled && scriptOk && workdirClean && mountClean && adapter != null && !nfcReady) {
            for (attempt in 0 until 10) {
                try { Thread.sleep(250) } catch (_: InterruptedException) { break }
                if (adapter.isEnabled) {
                    nfcReady = true
                    break
                }
            }
        }

        val restored = scriptOk && workdirClean && mountClean && nfcReady
        if (restored) {
            store.clearActiveRootState()
        } else {
            invalidateCache()
        }
        val verifyReasons = mutableListOf<String>()
        if (!scriptOk) verifyReasons.add("脚本未正常结束(exit=${res.exitCode})")
        if (!mountClean) verifyReasons.add("挂载点仍存在残留")
        if (!workdirClean) verifyReasons.add("临时目录未清理")
        if (!nfcReady) verifyReasons.add("系统 NFC 未恢复开启")
        val rawDetail = res.stderr.ifBlank { res.stdout }.trim()
        val reasonSummary = if (verifyReasons.isNotEmpty()) {
            verifyReasons.joinToString("、")
        } else {
            rawDetail.lineSequence().lastOrNull { it.isNotBlank() }?.take(120) ?: "exitCode=${res.exitCode}"
        }

        return JSONObject().apply {
            put("ok", restored)
            put("message", if (restored) {
                "已卸载临时覆盖并恢复系统默认 NFC 配置。"
            } else {
                "还原默认 NFC 配置失败（$reasonSummary），当前覆盖状态已保留，请重试。"
            })
            put(
                "log",
                "目标卸载: ${target.ifEmpty { "无" }}\n" +
                    "复核: script=$scriptOk, mountClean=$mountClean, workdirClean=$workdirClean, nfcReady=$nfcReady\n" +
                    "退出码: ${res.exitCode}\n" +
                    "状态: ${res.stdout.ifEmpty { res.stderr }}"
            )
        }
        }
    }

    private fun failJson(msg: String): JSONObject = JSONObject().apply {
        put("ok", false)
        put("message", msg)
    }

    companion object {
        private const val TAG = "RootUidEngine"
        private const val MAX_SU_OUTPUT_CHARS = 256 * 1024

        private data class ConfBlockSpan(val headerStart: Int, val openBraceIdx: Int, val closeBraceIdx: Int)

        /**
         * Hand-written comment-aware scanner for `NXP_CORE_CONF = { ... }` that properly skips
         * `# ...`, `// ...`, and `/* ... */` comments (including any `}` inside comments).
         */
        private fun findNxpCoreConfBlock(conf: String): ConfBlockSpan? {
            val len = conf.length
            var i = 0
            while (i < len) {
                val ch = conf[i]
                if (ch == '#') {
                    while (i < len && conf[i] != '\n') i++
                    continue
                }
                if (ch == '/' && i + 1 < len && conf[i + 1] == '/') {
                    i += 2
                    while (i < len && conf[i] != '\n') i++
                    continue
                }
                if (ch == '/' && i + 1 < len && conf[i + 1] == '*') {
                    i += 2
                    while (i + 1 < len && !(conf[i] == '*' && conf[i + 1] == '/')) i++
                    i = minOf(len, i + 2)
                    continue
                }
                val atLineStart = i == 0 || conf[i - 1] == '\n'
                if (atLineStart) {
                    var j = i
                    while (j < len && (conf[j] == ' ' || conf[j] == '\t' || conf[j] == '\r')) j++
                    if (conf.startsWith("NXP_CORE_CONF", j)) {
                        var k = j + "NXP_CORE_CONF".length
                        val nextBoundary = if (k < len) conf[k] else ' '
                        if (!nextBoundary.isLetterOrDigit() && nextBoundary != '_') {
                            while (k < len && (conf[k] == ' ' || conf[k] == '\t')) k++
                            if (k < len && conf[k] == '=') {
                                k++
                                while (k < len && (conf[k] == ' ' || conf[k] == '\t' || conf[k] == '\r' || conf[k] == '\n')) k++
                                if (k < len && conf[k] == '{') {
                                    val openIdx = k
                                    var p = openIdx + 1
                                    var depth = 1
                                    while (p < len && depth > 0) {
                                        val c = conf[p]
                                        if (c == '#') {
                                            while (p < len && conf[p] != '\n') p++
                                            continue
                                        }
                                        if (c == '/' && p + 1 < len && conf[p + 1] == '/') {
                                            p += 2
                                            while (p < len && conf[p] != '\n') p++
                                            continue
                                        }
                                        if (c == '/' && p + 1 < len && conf[p + 1] == '*') {
                                            p += 2
                                            while (p + 1 < len && !(conf[p] == '*' && conf[p + 1] == '/')) p++
                                            p = minOf(len, p + 2)
                                            continue
                                        }
                                        if (c == '{') depth++
                                        else if (c == '}') {
                                            depth--
                                            if (depth == 0) return ConfBlockSpan(i, openIdx, p)
                                        }
                                        p++
                                    }
                                    return null
                                }
                            }
                        }
                    }
                }
                i++
            }
            return null
        }

        internal fun hasUncommentedNxpConfigKey(conf: String): Boolean {
            val stripped = conf.replace(Regex("""/\*[\s\S]*?\*/"""), " ")
            return Regex("""(?m)^[ \t]*NXP_[A-Z0-9_]+[ \t]*=""").containsMatchIn(stripped)
        }

        internal fun hasUncommentedNxpCoreConfDeclaration(conf: String): Boolean {
            val stripped = conf.replace(Regex("""/\*[\s\S]*?\*/"""), " ")
            return Regex("""(?m)^[ \t]*NXP_CORE_CONF[ \t]*=""").containsMatchIn(stripped)
        }

        private fun parseCoreSetConfigTlvs(rawBody: String, logs: MutableList<String>): MutableList<Pair<Int, List<Int>>>? {
            val strippedBody = rawBody.replace(Regex("""/\*[\s\S]*?\*/|(?m)(?:#|//).*$"""), " ")
            val hexTokens = Regex("""\b(?:0[xX])?([0-9a-fA-F]{2})\b""")
                .findAll(strippedBody)
                .map { it.groupValues[1].toInt(16) }
                .toList()
            if (hexTokens.size < 4 || hexTokens[0] != 0x20 || hexTokens[1] != 0x02) {
                logs.add("NXP_CORE_CONF 头部非标准 NCI CORE_SET_CONFIG (20 02)")
                return null
            }
            val declaredPayloadLen = hexTokens[2]
            val actualPayloadLen = hexTokens.size - 3
            if (declaredPayloadLen != actualPayloadLen) {
                logs.add("NXP_CORE_CONF NCI 长度头不匹配或包含多条命令块（声明=${declaredPayloadLen}B，实际=${actualPayloadLen}B），已拒绝修改以防损坏配置")
                return null
            }
            val declaredParamCount = hexTokens[3]
            val tlvs = mutableListOf<Pair<Int, List<Int>>>()
            var idx = 4
            while (idx < hexTokens.size) {
                if (idx + 2 > hexTokens.size) {
                    logs.add("NXP_CORE_CONF 存在截断的 TLV 头部 (offset=$idx)")
                    return null
                }
                val tag = hexTokens[idx]
                val len = hexTokens[idx + 1]
                if (idx + 2 + len > hexTokens.size) {
                    logs.add("TLV 长度越界 (offset=$idx, tag=0x${tag.toString(16)}, len=$len)")
                    return null
                }
                tlvs.add(tag to hexTokens.subList(idx + 2, idx + 2 + len))
                idx += 2 + len
            }
            if (tlvs.size != declaredParamCount) {
                logs.add("NXP_CORE_CONF 参数计数不匹配（声明=$declaredParamCount，实际=${tlvs.size}），已拒绝修改")
                return null
            }
            return tlvs
        }

        private fun upsertTlv(tlvs: MutableList<Pair<Int, List<Int>>>, tag: Int, value: List<Int>): Boolean {
            val idx = tlvs.indexOfFirst { it.first == tag }
            return if (idx >= 0) {
                tlvs[idx] = tag to value
                true
            } else {
                tlvs.add(tag to value)
                false
            }
        }

        private fun applyRfParamsToTlvs(
            tlvs: MutableList<Pair<Int, List<Int>>>,
            uidBytes: ByteArray,
            sakByte: Byte?,
            atqaBytes: ByteArray?,
            atsBytes: ByteArray?,
            logs: MutableList<String>,
        ) {
            val replacedUid = upsertTlv(tlvs, 0x33, uidBytes.map { it.toInt() and 0xFF })
            logs.add(if (replacedUid) "已替换原有 LA_NFCID1 (0x33) 参数" else "原有配置无 0x33 字段，已安全追加 LA_NFCID1")

            if (sakByte != null) {
                val sakVal = listOf(sakByte.toInt() and 0xFF)
                upsertTlv(tlvs, 0x32, sakVal)
                logs.add("已同步写入 LA_SEL_INFO (0x32) SAK=${String.format("%02X", sakVal[0])}")
            }
            if (atqaBytes != null && atqaBytes.size == 2) {
                upsertTlv(tlvs, 0x30, listOf(atqaBytes[0].toInt() and 0x1F))
                upsertTlv(tlvs, 0x31, listOf(atqaBytes[1].toInt() and 0xFF))
                logs.add("已同步写入 ATQA (0x30/0x31) = ${NdefCodec.bytesToHex(atqaBytes, "")}")
            }
            if (atsBytes != null && atsBytes.isNotEmpty()) {
                upsertTlv(tlvs, 0x5B, atsBytes.map { it.toInt() and 0xFF })
                logs.add("已同步写入 LI_A_HIST_BY (0x5B) ATS = ${NdefCodec.bytesToHex(atsBytes, "")}")
            }
        }

        private fun formatNxpCoreConfBody(tlvs: List<Pair<Int, List<Int>>>, logs: MutableList<String>): String? {
            val payload = mutableListOf(tlvs.size)
            for ((tag, value) in tlvs) {
                payload.add(tag)
                payload.add(value.size)
                payload.addAll(value)
            }
            if (payload.size > 255) {
                logs.add("NCI CORE_SET_CONFIG 长度超过 255 字节限制")
                return null
            }
            return buildString {
                append("\n        ")
                append(String.format("%02X, %02X, %02X, %02X,\n", 0x20, 0x02, payload.size, payload[0]))
                for (tIndex in tlvs.indices) {
                    val (tag, value) = tlvs[tIndex]
                    append("        ")
                    append(String.format("%02X, %02X", tag, value.size))
                    for (b in value) append(String.format(", %02X", b))
                    if (tIndex != tlvs.lastIndex) append(",")
                    append("\n")
                }
            }
        }

        internal fun patchNxpCoreConf(
            conf: String,
            uidBytes: ByteArray,
            sakByte: Byte?,
            atqaBytes: ByteArray?,
            atsBytes: ByteArray?,
            logs: MutableList<String>
        ): String? {
            val span = findNxpCoreConfBlock(conf)
            val tlvs = if (span != null) {
                parseCoreSetConfigTlvs(conf.substring(span.openBraceIdx + 1, span.closeBraceIdx), logs) ?: return null
            } else {
                if (hasUncommentedNxpCoreConfDeclaration(conf)) {
                    logs.add("检测到语法异常或未闭合的 NXP_CORE_CONF 块，已拒绝修改以防损坏配置")
                    return null
                }
                if (!hasUncommentedNxpConfigKey(conf)) {
                    logs.add("配置文件未包含未注释的 NXP 配置项，已拒绝追加 NXP_CORE_CONF 以防误改非 NXP 配置")
                    return null
                }
                logs.add("原配置未包含有效 NXP_CORE_CONF 块，已识别为 NXP 配置并在末尾安全追加")
                mutableListOf()
            }

            applyRfParamsToTlvs(tlvs, uidBytes, sakByte, atqaBytes, atsBytes, logs)
            val formatted = formatNxpCoreConfBody(tlvs, logs) ?: return null

            return if (span != null) {
                val header = conf.substring(span.headerStart, span.openBraceIdx + 1)
                conf.replaceRange(span.headerStart..span.closeBraceIdx, "$header$formatted}")
            } else {
                val base = conf.trimEnd('\r', '\n')
                val prefixSep = if (base.isEmpty()) "" else "\n\n"
                "$base$prefixSep# NFCVault X temporary static UID override\nNXP_CORE_CONF={$formatted}\n"
            }
        }

        private fun safeName(path: String): String = path.replace(Regex("[^a-zA-Z0-9._-]"), "_")



        private val suMountLock = Any()

        internal fun buildApplyMountScript(
            quotedTarget: String,
            quotedPrev: String,
            quotedStage: String,
            restoreNfcOnFail: Boolean = true,
            patchedConfContent: String? = null,
        ): String {
            val writeOutCmd = if (patchedConfContent != null) {
                var eofMarker = "NFCVAULT_CONF_EOF_${UUID.randomUUID().toString().replace("-", "").take(12)}"
                while (patchedConfContent.contains(eofMarker)) {
                    eofMarker += "_X"
                }
                val normalized = if (patchedConfContent.endsWith("\n")) patchedConfContent else "$patchedConfContent\n"
                "umask 022\ncat <<'$eofMarker' > \"${'$'}OUT\"\n${normalized}$eofMarker"
            } else {
                "cp \"${'$'}STAGE\" \"${'$'}OUT\""
            }
            return """
            set -e
            TARGET=$quotedTarget
            PREV_TARGET=$quotedPrev
            STAGE=$quotedStage
            RESTORE_NFC=${if (restoreNfcOnFail) "1" else "0"}
            WORKDIR="/dev/.nfcvault"
            OUT="${'$'}WORKDIR/libnfc-patched.conf"
            MOUNTED_NEW=0

            cleanup_on_fail() {
              if [ "${'$'}MOUNTED_NEW" = "1" ]; then
                umount -l "${'$'}TARGET" 2>/dev/null || true
                rm -f "${'$'}OUT" 2>/dev/null || true
              fi
              if ! grep -Fq "/dev/.nfcvault" /proc/mounts 2>/dev/null && { [ -z "${'$'}TARGET" ] || ! grep -Fq " ${'$'}TARGET " /proc/mounts 2>/dev/null; } && { [ -z "${'$'}PREV_TARGET" ] || ! grep -Fq " ${'$'}PREV_TARGET " /proc/mounts 2>/dev/null; }; then
                echo "ROLLBACK_MOUNT_CLEAN"
              fi
              if [ "${'$'}RESTORE_NFC" = "1" ]; then
                svc nfc enable 2>/dev/null || cmd nfc enable 2>/dev/null || true
              fi
            }
            # Roll back any newly created bind mount and preserve original NFC enabled state on failure.
            trap 'cleanup_on_fail' EXIT
            svc nfc disable 2>/dev/null || cmd nfc disable 2>/dev/null || true
            if [ -n "${'$'}PREV_TARGET" ]; then
              umount -l "${'$'}PREV_TARGET" 2>/dev/null || true
            fi
            umount -l "${'$'}TARGET" 2>/dev/null || true

            mkdir -p "${'$'}WORKDIR"
            chmod 0755 "${'$'}WORKDIR"
            __NFCVAULT_WRITE_OUT_CMD__
            chmod 0644 "${'$'}OUT"
            chown root:root "${'$'}OUT" 2>/dev/null || true

            chcon --reference="${'$'}TARGET" "${'$'}OUT" 2>/dev/null || chcon u:object_r:vendor_configs_file:s0 "${'$'}OUT" 2>/dev/null || true
            mount --bind "${'$'}OUT" "${'$'}TARGET"
            MOUNTED_NEW=1

            pkill -f 'android\.hardware\.nfc-service' 2>/dev/null || true
            pkill -f 'android\.hardware\.nfc' 2>/dev/null || true
            pkill -f 'vendor\.nxp\.hardware\.nfc' 2>/dev/null || true
            pkill -f 'vendor\.nxp\.nfc' 2>/dev/null || true
            pkill -f 'com\.android\.nfc' 2>/dev/null || true
            killall com.android.nfc 2>/dev/null || true
            sleep 1
            (svc nfc enable 2>/dev/null || cmd nfc enable 2>/dev/null) || exit 1
            trap - EXIT
            echo "BIND_OK"
        """.trimIndent().replace("__NFCVAULT_WRITE_OUT_CMD__", writeOutCmd)
        }

        internal fun buildRestoreMountScript(
            quotedTarget: String,
            restoreNfcEnabled: Boolean,
        ): String = """
            TARGET=$quotedTarget
            RESTORE_NFC=${if (restoreNfcEnabled) "1" else "0"}
            if [ "${'$'}RESTORE_NFC" = "1" ]; then
              trap 'svc nfc enable 2>/dev/null || cmd nfc enable 2>/dev/null || true' EXIT
            fi
            svc nfc disable 2>/dev/null || cmd nfc disable 2>/dev/null || true
            if [ -n "${'$'}TARGET" ]; then
              umount -l "${'$'}TARGET" 2>/dev/null || true
            fi
            rm -rf /dev/.nfcvault 2>/dev/null || true
            pkill -f 'android\.hardware\.nfc-service' 2>/dev/null || true
            pkill -f 'android\.hardware\.nfc' 2>/dev/null || true
            pkill -f 'vendor\.nxp\.hardware\.nfc' 2>/dev/null || true
            pkill -f 'vendor\.nxp\.nfc' 2>/dev/null || true
            pkill -f 'com\.android\.nfc' 2>/dev/null || true
            killall com.android.nfc 2>/dev/null || true
            sleep 1
            if [ "${'$'}RESTORE_NFC" = "1" ]; then
              (svc nfc enable 2>/dev/null || cmd nfc enable 2>/dev/null) || exit 1
            fi
            trap - EXIT
            if [ ! -d /dev/.nfcvault ]; then
              echo "WORKDIR_CLEAN"
            fi
            if ! grep -Fq "/dev/.nfcvault" /proc/mounts 2>/dev/null && { [ -z "${'$'}TARGET" ] || ! grep -Fq " ${'$'}TARGET " /proc/mounts 2>/dev/null; }; then
              echo "MOUNT_CLEAN"
            fi
            echo "RESTORE_OK"
        """.trimIndent()
        private val VALID_CONF_PATH = Regex(
            "^/(odm|vendor|product|system_ext|system)/etc/[a-zA-Z0-9._/-]*libnfc[a-zA-Z0-9._-]*\\.conf$"
        )

        fun isValidConfigPath(path: String): Boolean {
            if (path.isEmpty() || path.contains("..")) return false
            if (path.contains('\n') || path.contains('\r') || path.contains('\u0000')) return false
            return VALID_CONF_PATH.matches(path)
        }

        fun shellSingleQuote(value: String): String {
            return "'" + value.replace("'", "'\"'\"'") + "'"
        }
    }

}
