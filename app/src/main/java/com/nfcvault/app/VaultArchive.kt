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
    private data class PendingRestore(val pending: JSONArray, val snapshot: String)

    private val limit = 16 * 1024 * 1024
    private val pendingBySource = HashMap<String, PendingRestore>()

    private fun checkSize(n: Int) {
        if (n > limit) throw IllegalArgumentException("备份超过 16 MiB 上限")
    }

    fun export(uri: Uri, pass: CharArray): ExportResult {
        val source = store.snapshot()
        val cards = JSONArray(source)
        require(cards.length() in 1..5000)
        var budget = source.toByteArray().size
        var skippedImages = 0
        checkSize(budget)
        for (i in 0 until cards.length()) {
            val item = cards.getJSONObject(i)
            val name = item.optString("bgImage")
            if (name.isNotEmpty()) {
                val file = images.resolveSafeFile(name)
                if (file != null && file.isFile && file.length() in 1L..2097152L) {
                    val jpg = Base64.encodeToString(file.readBytes(), Base64.NO_WRAP)
                    budget += jpg.length
                    checkSize(budget)
                    item.put("_jpg", jpg)
                } else {
                    Log.w(TAG, "Export skipped missing or invalid bgImage: $name")
                    item.remove("bgImage")
                    skippedImages += 1
                }
            }
        }
        val plain = cards.toString().toByteArray()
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
        var budget = source.toByteArray(Charsets.UTF_8).size
        checkSize(budget)
        for (i in 0 until cards.length()) {
            val item = cards.getJSONObject(i)
            val name = item.optString("bgImage")
            if (name.isNotEmpty()) {
                val file = images.resolveSafeFile(name)
                if (file != null && file.isFile && file.length() in 1L..2097152L) {
                    val jpg = Base64.encodeToString(file.readBytes(), Base64.NO_WRAP)
                    budget += jpg.length
                    checkSize(budget)
                    item.put("_jpg", jpg)
                }
            }
        }
        val out = cards.toString()
        checkSize(out.toByteArray(Charsets.UTF_8).size + 49)
        return out
    }

    /**
     * 供 WebDAV 云端恢复复用：先校验、去重、记录本地快照，禁止直接覆盖本地卡库。
     */
    fun previewFromJson(cardsJson: String): JSONObject {
        discard(SOURCE_WEBDAV)
        checkSize(cardsJson.toByteArray(Charsets.UTF_8).size)
        val backup = JSONArray(cardsJson)
        return previewCardsArray(backup, SOURCE_WEBDAV)
    }

    private fun previewCardsArray(backup: JSONArray, source: String): JSONObject {
        require(backup.length() in 1..5000) { "备份中没有有效的卡片数据" }
        val snap = store.snapshot()
        val existing = JSONArray(snap)
        val ids = HashSet<String>()
        val matches = HashSet<List<String>>()
        fun fingerprint(c: JSONObject) = listOf(c.optString("uid"), c.optString("ndefBase64"), c.optString("name"))
        for (i in 0 until existing.length()) {
            val c = existing.getJSONObject(i)
            ids.add(c.getString("id"))
            matches.add(fingerprint(c))
        }
        val add = JSONArray()
        val names = JSONArray()
        for (i in 0 until backup.length()) {
            val c = backup.getJSONObject(i)
            val id = c.getString("id")
            require(id.matches(Regex("[a-zA-Z0-9_-]{1,128}")) && c.getString("name").isNotBlank())
            for (field in listOf("uid", "kind", "techs", "summary", "bgImage", "payloadText", "wifiPass", "sak", "ndefBase64", "theme")) {
                require(!c.has(field) || c.get(field) is String)
            }
            if (c.has("autoSteps") && !c.isNull("autoSteps")) {
                require(c.optString("kind", "") == "auto") { "非自动化卡片不允许携带 autoSteps" }
                val rawSteps = c.get("autoSteps")
                require(rawSteps is JSONArray) { "autoSteps 必须为数组" }
                val stepErr = AutomationEngine.validateStepsArray(rawSteps)
                require(stepErr == null) { stepErr ?: "autoSteps 校验失败" }
            }
            if (!ids.add(id) || fingerprint(c) in matches) continue
            c.remove("bgImage")
            add.put(c)
            if (names.length() < 4) names.put(c.getString("name").take(32))
        }
        synchronized(pendingBySource) {
            pendingBySource[source] = PendingRestore(add, snap)
        }
        return JSONObject()
            .put("add", add.length())
            .put("skip", backup.length() - add.length())
            .put("names", names)
    }

    fun discard(source: String = SOURCE_LOCAL) {
        synchronized(pendingBySource) {
            pendingBySource.remove(source)
        }
    }

    fun merge(source: String = SOURCE_LOCAL): Int {
        val state = synchronized(pendingBySource) { pendingBySource[source] }
            ?: throw IllegalArgumentException("没有待合并的恢复数据")
        val add = state.pending
        val snap = state.snapshot
        val result = JSONArray(snap)
        val created = mutableListOf<File>()
        try {
            for (i in 0 until add.length()) {
                val c = add.getJSONObject(i)
                if (c.has("_jpg")) {
                    val data = Base64.decode(c.getString("_jpg"), Base64.DEFAULT)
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
                }
                result.put(c)
            }
            synchronized(store) {
                if (store.snapshot() != snap) {
                    throw IllegalStateException("恢复期间本地卡包已发生变动，为避免数据丢失已中止合并，请重新拉取预览")
                }
                if (!store.saveCardsJson(result.toString())) {
                    throw IllegalStateException("保存合并后的卡包失败，请检查设备存储空间")
                }
            }
            return add.length()
        } catch (e: Exception) {
            created.forEach { it.delete() }
            throw e
        } finally {
            discard(source)
        }
    }

    companion object {
        private const val TAG = "VaultArchive"
        const val SOURCE_LOCAL = "local"
        const val SOURCE_WEBDAV = "webdav"
    }
}
