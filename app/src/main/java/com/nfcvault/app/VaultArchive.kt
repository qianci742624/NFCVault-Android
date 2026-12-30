package com.nfcvault.app

import android.util.Log
import android.content.Context
import android.net.Uri
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.SecureRandom
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

internal object Envelope {
    private val magic = "NFCV1".toByteArray()
    private fun cipher(mode: Int, password: CharArray, header: ByteArray): Cipher {
        require(header.copyOfRange(0, 5).contentEquals(magic))
        val spec = PBEKeySpec(password, header.copyOfRange(5, 21), 600000, 256)
        val key = try {
            SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
        } finally {
            spec.clearPassword()
        }
        try {
            return Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(mode, SecretKeySpec(key, "AES"), GCMParameterSpec(128, header.copyOfRange(21, 33)))
                updateAAD(header)
            }
        } finally {
            key.fill(0)
        }
    }

    fun seal(password: CharArray, data: ByteArray): ByteArray {
        require(password.isNotEmpty()) { "备份密码不能为空" }
        val header = magic + ByteArray(28).also { SecureRandom().nextBytes(it) }
        return header + cipher(Cipher.ENCRYPT_MODE, password, header).doFinal(data)
    }

    fun open(password: CharArray, data: ByteArray): ByteArray {
        require(data.size >= 49)
        return cipher(Cipher.DECRYPT_MODE, password, data.copyOf(33)).doFinal(data, 33, data.size - 33)
    }
}

internal class VaultArchive(val context: Context, val store: VaultStore, val images: CardImageStore) {

    data class ExportResult(val exported: Int, val skippedImages: Int)
    internal data class PreparedPreview(val previewJson: JSONObject, val pending: JSONArray, val snapshot: String)
    internal data class PendingRestore(val pending: JSONArray, val snapshot: String, val opId: Long = 0L)

    internal class PendingRestoreStore {
        private val pendingBySource = HashMap<String, PendingRestore>()
        private val latestOpIdBySource = HashMap<String, Long>()

        fun publish(
            source: String,
            pending: JSONArray,
            snapshot: String,
            opId: Long = 0L,
            isCurrentOp: () -> Boolean = { true },
        ): Boolean = synchronized(this) {
            if (!isCurrentOp()) return@synchronized false
            if (opId > 0L) {
                val latest = latestOpIdBySource[source] ?: 0L
                if (opId < latest) return@synchronized false
                latestOpIdBySource[source] = opId
            }
            pendingBySource[source] = PendingRestore(pending, snapshot, opId)
            true
        }

        fun discard(source: String, expectedOpId: Long = 0L) = synchronized(this) {
            if (expectedOpId > 0L) {
                val cur = pendingBySource[source]
                if (cur != null && cur.opId != expectedOpId) return@synchronized
            }
            pendingBySource.remove(source)
            Unit
        }

        fun takeForMerge(source: String, expectedOpId: Long = 0L): PendingRestore = synchronized(this) {
            val cur = pendingBySource[source]
                ?: throw IllegalArgumentException("没有待合并的恢复数据")
            if (expectedOpId > 0L && cur.opId != expectedOpId) {
                throw IllegalStateException("恢复任务已过期或与当前预览不匹配，请重新拉取预览")
            }
            pendingBySource.remove(source)
            cur
        }
    }

    private val limit = 16 * 1024 * 1024
    private val pendingStore = PendingRestoreStore()

    private fun checkSize(n: Int) {
        if (n > limit) throw IllegalArgumentException("备份超过 16 MiB 上限")
    }

    private fun embedCardImages(cards: JSONArray, initialBudget: Int): Int {
        var budget = initialBudget
        var skippedImages = 0
        checkSize(budget)
        for (i in 0 until cards.length()) {
            val item = cards.getJSONObject(i)
            val name = item.optString("bgImage")
            if (name.isNotEmpty()) {
                val file = images.resolveSafeFile(name)
                if (file != null && file.isFile && file.length() in 1L..MAX_SINGLE_IMAGE_BYTES.toLong()) {
                    val jpg = Base64.encodeToString(file.readBytes(), Base64.NO_WRAP)
                    budget += jpg.length
                    checkSize(budget)
                    item.put("_jpg", jpg)
                } else {
                    Log.w(TAG, "Backup skipped missing or invalid bgImage: $name")
                    item.remove("bgImage")
                    skippedImages += 1
                }
            }
        }
        return skippedImages
    }

    fun export(uri: Uri, pass: CharArray): ExportResult {
        val source = store.snapshot()
        val cards = JSONArray(source)
        require(cards.length() >= 1) { "当前卡包为空，无可导出的卡片" }
        require(cards.length() <= 5000) { "卡片数量超过 5000 张上限，无法导出" }
        val skippedImages = embedCardImages(cards, source.toByteArray(Charsets.UTF_8).size)
        val plain = cards.toString().toByteArray(Charsets.UTF_8)
        checkSize(plain.size + 49)
        val data = Envelope.seal(pass, plain)
        requireNotNull(context.contentResolver.openOutputStream(uri, "wt")).use { it.write(data) }
        return ExportResult(cards.length(), skippedImages)
    }

    fun preview(uri: Uri, pass: CharArray): JSONObject {
        discard(SOURCE_LOCAL)
        val bytes = ByteArrayOutputStream()
        requireNotNull(context.contentResolver.openInputStream(uri)).use { stream ->
            val buf = ByteArray(8192)
            while (true) {
                val n = stream.read(buf)
                if (n < 0) break
                checkSize(bytes.size() + n)
                bytes.write(buf, 0, n)
            }
        }
        val backup = JSONArray(String(Envelope.open(pass, bytes.toByteArray()), Charsets.UTF_8))
        return previewCardsArray(backup, SOURCE_LOCAL)
    }

    /**
     * 构建含自定义背景图（_jpg）的快照 JSON，供 WebDAV 异机同步复用。
     * 缺失的本地背景文件会静默跳过，整体大小受 16 MiB 上限保护，完全兼容旧版纯 JSON 备份。
     */
    fun buildSnapshotWithImagesJson(): String {
        val source = store.snapshot()
        val cards = JSONArray(source)
        if (cards.length() == 0) return "[]"
        require(cards.length() <= 5000) { "卡片数量超过上限" }
        embedCardImages(cards, source.toByteArray(Charsets.UTF_8).size)
        val out = cards.toString()
        checkSize(out.toByteArray(Charsets.UTF_8).size + 49)
        return out
    }

    /**
     * 解析并校验云端备份 JSON 到局部变量，绝不在发布前无条件覆盖/清空现有待合并任务。
     */
    internal fun preparePreviewFromJson(cardsJson: String): PreparedPreview {
        checkSize(cardsJson.toByteArray(Charsets.UTF_8).size)
        val backup = JSONArray(cardsJson)
        val snap = store.snapshot()
        val existing = JSONArray(snap)
        val filtered = filterNewBackupCards(existing, backup, ::validateBackupCardObject)
        val preview = JSONObject()
            .put("add", filtered.add.length())
            .put("skip", filtered.skip)
            .put("names", filtered.names)
        return PreparedPreview(preview, filtered.add, snap)
    }

    /**
     * 在锁内校验任务编号后发布预览；过期的旧 opId 返回 false 且绝不覆写新任务。
     */
    internal fun publishPreparedPreview(
        source: String,
        prepared: PreparedPreview,
        opId: Long = 0L,
        isCurrentOp: () -> Boolean = { true },
    ): Boolean = pendingStore.publish(source, prepared.pending, prepared.snapshot, opId, isCurrentOp)

    /**
     * 供 WebDAV 云端恢复复用：先解析至局部变量，再按 opId 校验发布，禁止过期请求覆盖新预览。
     */
    fun previewFromJson(cardsJson: String, opId: Long = 0L): JSONObject {
        val prepared = preparePreviewFromJson(cardsJson)
        if (!publishPreparedPreview(SOURCE_WEBDAV, prepared, opId)) {
            throw IllegalStateException("云端恢复预览已过期，请以最新预览为准")
        }
        return prepared.previewJson
    }

    private fun previewCardsArray(backup: JSONArray, source: String): JSONObject {
        val snap = store.snapshot()
        val existing = JSONArray(snap)
        val filtered = filterNewBackupCards(existing, backup, ::validateBackupCardObject)
        pendingStore.publish(source, filtered.add, snap, 0L)
        return JSONObject()
            .put("add", filtered.add.length())
            .put("skip", filtered.skip)
            .put("names", filtered.names)
    }

    fun discard(source: String = SOURCE_LOCAL, expectedOpId: Long = 0L) {
        pendingStore.discard(source, expectedOpId)
    }

    fun merge(source: String = SOURCE_LOCAL, expectedOpId: Long = 0L): Int {
        val state = pendingStore.takeForMerge(source, expectedOpId)
        val add = state.pending
        val snap = state.snapshot
        val result = JSONArray(snap)
        val created = mutableListOf<File>()
        try {
            for (i in 0 until add.length()) {
                val c = add.getJSONObject(i)
                val rawJpg = if (c.has("_jpg") && !c.isNull("_jpg")) (c.opt("_jpg") as? String)?.trim().orEmpty() else ""
                if (rawJpg.isNotEmpty()) {
                    val data = decodeValidatedBackupImageBase64(rawJpg)
                    val opts = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
                    android.graphics.BitmapFactory.decodeByteArray(data, 0, data.size, opts)
                    require(opts.outMimeType == "image/jpeg" && opts.outWidth in 1..1920 && opts.outHeight in 1..1920)
                    val bgDir = File(context.filesDir, "card_bgs")
                    if (!bgDir.exists()) bgDir.mkdirs()
                    val file = File(bgDir, "bg_${UUID.randomUUID()}.jpg")
                    created.add(file)
                    file.writeBytes(data)
                    c.put("bgImage", file.name)
                    c.remove("_jpg")
                } else {
                    stripUntrustedBgImage(c)
                }
                result.put(c)
            }
            synchronized(VaultCardStorage.vaultFileLock) {
                if (store.snapshot() != snap) {
                    throw IllegalStateException("恢复期间本地卡包已发生变动，为避免数据丢失已中止合并，请重新拉取预览")
                }
                if (!store.saveCardsJson(result.toString())) {
                    throw IllegalStateException("保存合并后的卡包失败，请检查设备存储空间")
                }
            }
            return add.length()
        } catch (e: Exception) {
            created.forEach { f -> runCatching { f.delete() } }
            throw e
        }
    }

    companion object {
        private const val TAG = "VaultArchive"
        internal const val MAX_SINGLE_IMAGE_BYTES = 2 * 1024 * 1024
        private const val MAX_SINGLE_IMAGE_B64_CHARS = 3 * 1024 * 1024

        internal fun decodeValidatedBackupImageBase64(rawJpg: String): ByteArray {
            require(rawJpg.length <= MAX_SINGLE_IMAGE_B64_CHARS) { "单张备份背景图体积超过 2 MiB 上限" }
            val normalized = rawJpg.replace(Regex("\\s+"), "")
            require(normalized.isNotEmpty()) { "备份背景图数据为空" }
            val data = java.util.Base64.getDecoder().decode(normalized)
            require(data.size in 3..MAX_SINGLE_IMAGE_BYTES) { "单张备份背景图体积无效或超过 2 MiB 上限" }
            require(
                (data[0].toInt() and 0xFF) == 0xFF &&
                    (data[1].toInt() and 0xFF) == 0xD8 &&
                    (data[2].toInt() and 0xFF) == 0xFF
            ) { "备份背景图不是合法的 JPEG 格式" }
            return data
        }

        /**
         * Backup cards without embedded `_jpg` bytes must never inject arbitrary local `bgImage`
         * filenames (which could reference or cause GC deletion of another local card's background).
         */
        internal fun stripUntrustedBgImage(card: JSONObject) {
            card.remove("_jpg")
            card.remove("bgImage")
            card.remove("bgStyle")
        }
        const val SOURCE_LOCAL = "local"
        const val SOURCE_WEBDAV = "webdav"

        internal data class FilteredBackupResult(val add: JSONArray, val skip: Int, val names: JSONArray)

        private fun normalizeHexField(raw: String): String =
            raw.replace(Regex("[:\\s-]+"), "").uppercase()

        private fun canonicalJson(value: Any?): String {
            return when (value) {
                null, JSONObject.NULL -> "null"
                is JSONObject -> {
                    val keys = value.keys().asSequence().toList().sorted()
                    keys.joinToString(prefix = "{", postfix = "}", separator = ",") { k ->
                        JSONObject.quote(k) + ":" + canonicalJson(value.opt(k))
                    }
                }
                is JSONArray -> {
                    (0 until value.length()).joinToString(prefix = "[", postfix = "]", separator = ",") { idx ->
                        canonicalJson(value.opt(idx))
                    }
                }
                is String -> JSONObject.quote(value.trim())
                else -> JSONObject.quote(value.toString())
            }
        }

        private fun canonicalJsonList(raw: Any?): String {
            return when (raw) {
                null, JSONObject.NULL -> ""
                is JSONArray -> if (raw.length() == 0) "" else canonicalJson(raw)
                is String -> {
                    val trimmed = raw.trim()
                    if (trimmed.isEmpty() || trimmed == "[]") "" else trimmed
                }
                else -> canonicalJson(raw)
            }
        }

        /**
         * Content-based deduplication fingerprint using normalized business fields rather than card name:
         * - Physical tag identity (UID + RF params) and/or logical payload (kind, NDEF, payloadText,
         *   wifiPass, vCard, Bluetooth, AAR, multiRecords, autoSteps) define uniqueness.
         * - Only when all substantive content fields are empty (placeholder card) does name disambiguate.
         */
        internal fun validateBackupCardObject(c: JSONObject) {
            val id = c.getString("id")
            require(id.matches(Regex("[a-zA-Z0-9_-]{1,128}")) && c.getString("name").isNotBlank())
            for (field in listOf("uid", "kind", "techs", "summary", "bgImage", "payloadText", "wifiPass", "sak", "ndefBase64", "theme")) {
                require(!c.has(field) || c.get(field) is String)
            }
            if (c.has("_jpg") && !c.isNull("_jpg")) {
                val rawJpg = c.get("_jpg")
                require(rawJpg is String) { "_jpg 必须为 Base64 字符串" }
                if (rawJpg.isNotBlank()) {
                    decodeValidatedBackupImageBase64(rawJpg)
                }
            }
            if (c.has("bgStyle") && !c.isNull("bgStyle")) {
                require(c.get("bgStyle") is JSONObject) { "bgStyle 必须为对象" }
            }
            if (c.has("multiRecords") && !c.isNull("multiRecords")) {
                val mr = c.get("multiRecords")
                // Import intentionally permits up to 16 legacy/external records for preservation;
                // the interactive editor caps editing at 6 rows without truncating larger cards.
                require(mr is JSONArray && mr.length() <= 16) { "multiRecords 必须为不超过 16 项的数组" }
            }
            if (c.has("autoSteps") && !c.isNull("autoSteps")) {
                require(c.optString("kind", "") == "auto") { "非自动化卡片不允许携带 autoSteps" }
                val rawSteps = c.get("autoSteps")
                require(rawSteps is JSONArray) { "autoSteps 必须为数组" }
                val stepErr = AutomationEngine.validateStepsArray(rawSteps)
                require(stepErr == null) { stepErr ?: "autoSteps 校验失败" }
            }
        }

        internal fun cardFingerprint(c: JSONObject): String {
            val kind = c.optString("kind", "").trim().lowercase()
            val uid = normalizeHexField(c.optString("uid", ""))
            val ndef = c.optString("ndefBase64", "").replace(Regex("\\s+"), "")
            val payloadText = c.optString("payloadText", "").trim()
            val wifiPass = c.optString("wifiPass", "")
            val sak = normalizeHexField(c.optString("sak", ""))
            val atqa = normalizeHexField(c.optString("atqa", ""))
            val ats = normalizeHexField(c.optString("ats", ""))
            val aarPkg = c.optString("aarPkg", "").trim()
            val btMac = normalizeHexField(c.optString("btMac", ""))
            val btName = c.optString("btName", "").trim()
            val vcName = c.optString("vcName", "").trim()
            val vcPhone = c.optString("vcPhone", "").trim()
            val vcEmail = c.optString("vcEmail", "").trim()
            val vcUrl = c.optString("vcUrl", "").trim()
            val multiRecords = canonicalJsonList(c.opt("multiRecords"))
            val autoSteps = canonicalJsonList(c.opt("autoSteps"))

            val hasContent = listOf(
                uid, ndef, payloadText, wifiPass, sak, atqa, ats,
                aarPkg, btMac, btName, vcName, vcPhone, vcEmail, vcUrl,
                multiRecords, autoSteps
            ).any { it.isNotEmpty() }

            val fields = if (hasContent) {
                listOf(
                    "content", kind, uid, ndef, payloadText, wifiPass, sak, atqa, ats,
                    aarPkg, btMac, btName, vcName, vcPhone, vcEmail, vcUrl,
                    multiRecords, autoSteps
                )
            } else {
                listOf("placeholder", kind, c.optString("name", "").trim())
            }
            return JSONArray(fields).toString()
        }

        internal fun filterNewBackupCards(
            existing: JSONArray,
            backup: JSONArray,
            validateCard: (JSONObject) -> Unit = { c ->
                val id = c.getString("id")
                require(id.matches(Regex("[a-zA-Z0-9_-]{1,128}")) && c.getString("name").isNotBlank())
            },
        ): FilteredBackupResult {
            require(backup.length() in 0..5000) { "备份卡片数量超过上限（最多 5000 张）" }
            if (backup.length() == 0) {
                return FilteredBackupResult(JSONArray(), 0, JSONArray())
            }
            val ids = HashSet<String>()
            val matches = HashSet<String>()
            for (i in 0 until existing.length()) {
                val c = existing.getJSONObject(i)
                ids.add(c.getString("id"))
                matches.add(cardFingerprint(c))
            }
            val add = JSONArray()
            val names = JSONArray()
            for (i in 0 until backup.length()) {
                val c = backup.getJSONObject(i)
                validateCard(c)
                val id = c.getString("id")
                val fp = cardFingerprint(c)
                if (!ids.add(id) || !matches.add(fp)) continue
                c.remove("bgImage")
                add.put(c)
                if (names.length() < 4) names.put(c.getString("name").take(32))
            }
            return FilteredBackupResult(add, backup.length() - add.length(), names)
        }
    }
}
