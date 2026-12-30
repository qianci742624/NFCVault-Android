package com.nfcvault.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

/**
 * WebDAV 加密云同步（支持坚果云等标准 WebDAV）：
 * 1. 本地凭据（账号、密码、加密口令）使用 Android Keystore AES-256-GCM 加密存储，避免明文落盘；
 * 2. 上传前在本地用 NFV2 格式（PBKDF2-HMAC-SHA256 600,000 次 + AES-256-GCM + 文件头 AAD）加密，
 *    同时向下兼容旧版 NFV1（65,536 次）密文解密；
 * 3. 关闭 HttpURLConnection 自动重定向，仅允许同源（scheme/host/effectivePort 完全一致）HTTPS 跳转，
 *    跨源重定向一律拒绝，防止 Basic 凭据随跨源重定向泄露；
 * 4. 下载解密仅返回明文 JSON，由 VaultArchive 执行预览、去重与并发变动检测后再确认合并。
 */
class WebDavSyncManager(context: Context) {

    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    data class Config(
        val url: String,
        val username: String,
        val password: String,
        val passphrase: String,
        val autoSync: Boolean,
        val credentialError: String = "",
    ) {
        val isReady: Boolean
            get() = credentialError.isEmpty() &&
                url.startsWith("https://", ignoreCase = true) &&
                username.isNotBlank() &&
                password.isNotBlank() &&
                passphrase.isNotBlank()
    }

    init {
        migrateLegacyPlaintextIfNeeded()
    }

    private fun getOrCreateKeystoreKey(): SecretKey {
        cachedKeystoreKey?.let { return it }
        return synchronized(keystoreKeyLock) {
            cachedKeystoreKey?.let { return@synchronized it }
            val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val existing = ks.getKey(KEY_ALIAS, null) as? SecretKey
            val resolved = existing ?: run {
                val keyGen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
                val spec = KeyGenParameterSpec.Builder(
                    KEY_ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
                )
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build()
                keyGen.init(spec)
                keyGen.generateKey()
            }
            cachedKeystoreKey = resolved
            resolved
        }
    }

    private fun evictCachedKeystoreKey() {
        synchronized(keystoreKeyLock) {
            cachedKeystoreKey = null
        }
    }

    private fun protectSecretOnce(plain: String): String {
        val key = getOrCreateKeystoreKey()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val iv = cipher.iv
        val ct = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        val combined = ByteArray(1 + iv.size + ct.size)
        combined[0] = iv.size.toByte()
        System.arraycopy(iv, 0, combined, 1, iv.size)
        System.arraycopy(ct, 0, combined, 1 + iv.size, ct.size)
        return Base64.encodeToString(combined, Base64.NO_WRAP)
    }

    private fun protectSecret(plain: String): String {
        if (plain.isEmpty()) return ""
        return try {
            protectSecretOnce(plain)
        } catch (e: GeneralSecurityException) {
            evictCachedKeystoreKey()
            protectSecretOnce(plain)
        }
    }

    private fun unprotectSecretOnce(iv: ByteArray, ct: ByteArray): String {
        val key = getOrCreateKeystoreKey()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
        return String(cipher.doFinal(ct), Charsets.UTF_8)
    }

    private fun unprotectSecret(encoded: String?): String {
        if (encoded.isNullOrEmpty()) return ""
        return try {
            val combined = Base64.decode(encoded, Base64.NO_WRAP)
            if (combined.size < 2) throw IllegalStateException("WebDAV 加密凭据格式受损")
            val ivLen = combined[0].toInt() and 0xFF
            if (ivLen <= 0 || combined.size <= 1 + ivLen) throw IllegalStateException("WebDAV 加密凭据 IV 异常")
            val iv = combined.copyOfRange(1, 1 + ivLen)
            val ct = combined.copyOfRange(1 + ivLen, combined.size)
            try {
                unprotectSecretOnce(iv, ct)
            } catch (e: GeneralSecurityException) {
                evictCachedKeystoreKey()
                unprotectSecretOnce(iv, ct)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Keystore secret decryption failed", e)
            throw IllegalStateException("WebDAV 加密凭据解密失败（Keystore 密钥可能已变更），请重新输入凭据并保存", e)
        }
    }

    @Volatile
    internal var legacyPlaintextCleanupPending: Boolean = false
        private set

    private fun migrateLegacyPlaintextIfNeeded() {
        val hasLegacy = prefs.contains("username") || prefs.contains("password") || prefs.contains("passphrase")
        if (!hasLegacy) {
            legacyPlaintextCleanupPending = false
            return
        }
        try {
            val result = runLegacyCredentialMigration(
                hasLegacy = true,
                readLegacy = { key -> prefs.getString(key, "") ?: "" },
                hasEncrypted = { key -> prefs.contains(key) },
                readEncrypted = { key -> prefs.getString(key, null) },
                protect = ::protectSecret,
                unprotect = ::unprotectSecret,
                commitEncrypted = { updates ->
                    if (updates.isEmpty()) true
                    else {
                        val encEditor = prefs.edit()
                        updates.forEach { (k, v) -> encEditor.putString(k, v) }
                        encEditor.commit()
                    }
                },
                commitLegacyRemoval = {
                    prefs.edit().remove("username").remove("password").remove("passphrase").commit()
                },
            )
            legacyPlaintextCleanupPending = result.cleanupPending
            if (!result.completed && result.error.isNotEmpty()) {
                Log.e(TAG, "Legacy credential migration incomplete: ${result.error}")
            }
        } catch (e: Exception) {
            legacyPlaintextCleanupPending = true
            Log.e(TAG, "Legacy credential migration failed; keeping legacy plaintext untouched", e)
        }
    }

    fun getConfig(): Config {
        if (legacyPlaintextCleanupPending) {
            migrateLegacyPlaintextIfNeeded()
        }
        val url = prefs.getString("url", "") ?: ""
        val autoSync = prefs.getBoolean("autoSync", false)
        return try {
            Config(
                url = url,
                username = unprotectSecret(prefs.getString(KEY_ENC_USER, null)),
                password = unprotectSecret(prefs.getString(KEY_ENC_PASS, null)),
                passphrase = unprotectSecret(prefs.getString(KEY_ENC_KEY, null)),
                autoSync = autoSync,
            )
        } catch (e: Exception) {
            Config(
                url = url,
                username = "",
                password = "",
                passphrase = "",
                autoSync = autoSync,
                credentialError = e.message ?: "WebDAV 加密凭据解密失败，请重新输入并保存",
            )
        }
    }

    fun saveConfig(url: String, username: String, password: String, passphrase: String, autoSync: Boolean): Boolean {
        return try {
            val current = getConfig()
            if (current.credentialError.isNotEmpty() && (password.isEmpty() || passphrase.isEmpty())) {
                Log.w(TAG, "Refusing partial WebDAV config save while existing credentials failed decryption")
                return false
            }
            val newUrl = url.trim()
            val sameServer = current.url.isBlank() || isSameServerOrigin(current.url, newUrl)
            // Never silently reuse saved credentials against a different WebDAV server origin.
            val finalPass = if (password.isNotEmpty()) password else if (sameServer) current.password else ""
            val finalKey = if (passphrase.isNotEmpty()) passphrase else if (sameServer) current.passphrase else ""
            val editor = prefs.edit()
                .putString("url", newUrl)
                .putString(KEY_ENC_USER, protectSecret(username.trim()))
                .putString(KEY_ENC_PASS, protectSecret(finalPass))
                .putString(KEY_ENC_KEY, protectSecret(finalKey))
                .putBoolean("autoSync", autoSync)
                .remove("username")
                .remove("password")
                .remove("passphrase")
            val committed = editor.commit()
            if (committed) {
                legacyPlaintextCleanupPending = false
            }
            committed
        } catch (e: Exception) {
            Log.e(TAG, "Failed to save encrypted WebDAV config", e)
            false
        }
    }

    fun getConfigJson(): String {
        val c = getConfig()
        return JSONObject().apply {
            put("url", c.url)
            put("username", c.username)
            put("hasPassword", c.password.isNotEmpty())
            put("hasPassphrase", c.passphrase.isNotEmpty())
            put("autoSync", c.autoSync)
            if (c.credentialError.isNotEmpty()) put("credentialError", c.credentialError)
            if (legacyPlaintextCleanupPending) put("legacyCleanupPending", true)
        }.toString()
    }

    fun uploadEncrypted(cardsJson: String): JSONObject {
        val cfg = getConfig()
        if (cfg.credentialError.isNotEmpty()) return resultJson(false, cfg.credentialError)
        if (!cfg.isReady) return resultJson(false, "请先完整填写 HTTPS WebDAV 地址、账号密码与加密口令")
        return try {
            val plainBytes = cardsJson.toByteArray(Charsets.UTF_8)
            if (plainBytes.size > MAX_BACKUP_BYTES) {
                return resultJson(false, "卡包及背景图总大小超过 16 MiB 上限，无法上传")
            }
            val cipherBlob = encrypt(plainBytes, cfg.passphrase)
            if (cipherBlob.size > MAX_BACKUP_BYTES) {
                return resultJson(false, "加密后备份体积超过 16 MiB 上限，无法上传")
            }
            val endpoint = normalizeBackupUrl(cfg.url)
            val res = executeRequestWithSameOriginRedirects(
                initialUrlStr = endpoint,
                method = "PUT",
                username = cfg.username,
                password = cfg.password,
                body = cipherBlob,
                maxResponseBytes = MAX_BACKUP_BYTES,
                requireHttps = true,
            )
            if (res.code in 200..299) {
                resultJson(true, "已加密上传到 WebDAV（HTTP ${res.code}）")
            } else {
                resultJson(false, "上传失败（HTTP ${res.code}）")
            }
        } catch (e: Exception) {
            resultJson(false, "上传异常：${e.message ?: e.javaClass.simpleName}")
        }
    }

    /**
     * 仅从 WebDAV 流式限长拉取并解密出明文 JSON，绝不直接覆盖本地卡库。
     */
    fun downloadDecryptedJson(): Pair<String?, String> {
        val cfg = getConfig()
        if (cfg.credentialError.isNotEmpty()) return null to cfg.credentialError
        if (!cfg.isReady) return null to "请先配置 WebDAV 与加密口令"
        return try {
            val endpoint = normalizeBackupUrl(cfg.url)
            val res = executeRequestWithSameOriginRedirects(
                initialUrlStr = endpoint,
                method = "GET",
                username = cfg.username,
                password = cfg.password,
                body = null,
                maxResponseBytes = MAX_BACKUP_BYTES,
                requireHttps = true,
            )
            if (res.code !in 200..299) {
                return null to "下载失败（HTTP ${res.code}）"
            }
            val plain = String(decrypt(res.body, cfg.passphrase), Charsets.UTF_8)
            plain to ""
        } catch (e: Exception) {
            null to "下载或解密失败：${e.message ?: e.javaClass.simpleName}"
        }
    }

    private fun normalizeBackupUrl(base: String): String = normalizeBackupUrlPath(base)

    private fun encrypt(plain: ByteArray, passphrase: String): ByteArray =
        encryptBlob(plain, passphrase, DEFAULT_KDF_ITERATIONS)

    private fun decrypt(blob: ByteArray, passphrase: String): ByteArray =
        decryptBlob(blob, passphrase)

    private fun resultJson(ok: Boolean, message: String): JSONObject = JSONObject().apply {
        put("ok", ok)
        put("message", message)
    }

    companion object {
        private const val TAG = "WebDavSyncManager"

        internal data class LegacyMigrationResult(
            val completed: Boolean,
            val cleanupPending: Boolean,
            val error: String = "",
        )

        internal fun runLegacyCredentialMigration(
            hasLegacy: Boolean,
            readLegacy: (String) -> String,
            hasEncrypted: (String) -> Boolean,
            readEncrypted: (String) -> String?,
            protect: (String) -> String,
            unprotect: (String?) -> String,
            commitEncrypted: (Map<String, String>) -> Boolean,
            commitLegacyRemoval: () -> Boolean,
        ): LegacyMigrationResult {
            if (!hasLegacy) return LegacyMigrationResult(completed = true, cleanupPending = false)
            val u = readLegacy("username")
            val p = readLegacy("password")
            val k = readLegacy("passphrase")
            val updates = LinkedHashMap<String, String>()
            val migrateUser = u.isNotEmpty() && !hasEncrypted(KEY_ENC_USER)
            val migratePass = p.isNotEmpty() && !hasEncrypted(KEY_ENC_PASS)
            val migrateKey = k.isNotEmpty() && !hasEncrypted(KEY_ENC_KEY)
            if (migrateUser) updates[KEY_ENC_USER] = protect(u)
            if (migratePass) updates[KEY_ENC_PASS] = protect(p)
            if (migrateKey) updates[KEY_ENC_KEY] = protect(k)
            if (updates.isNotEmpty() && !commitEncrypted(updates)) {
                return LegacyMigrationResult(
                    completed = false,
                    cleanupPending = true,
                    error = "sync commit of encrypted credentials returned false",
                )
            }
            if (migrateUser && unprotect(readEncrypted(KEY_ENC_USER)) != u) {
                throw IllegalStateException("WebDAV 用户名迁移回读校验不一致")
            }
            if (migratePass && unprotect(readEncrypted(KEY_ENC_PASS)) != p) {
                throw IllegalStateException("WebDAV 密码迁移回读校验不一致")
            }
            if (migrateKey && unprotect(readEncrypted(KEY_ENC_KEY)) != k) {
                throw IllegalStateException("WebDAV 加密口令迁移回读校验不一致")
            }
            if (!commitLegacyRemoval()) {
                return LegacyMigrationResult(
                    completed = false,
                    cleanupPending = true,
                    error = "sync commit removing legacy plaintext credentials returned false",
                )
            }
            return LegacyMigrationResult(completed = true, cleanupPending = false)
        }
        private const val PREFS_NAME = "nfcvault_webdav"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "nfcvault_webdav_cred_v1"
        private val keystoreKeyLock = Any()
        @Volatile private var cachedKeystoreKey: SecretKey? = null
        private const val KEY_ENC_USER = "enc_username"
        private const val KEY_ENC_PASS = "enc_password"
        private const val KEY_ENC_KEY = "enc_passphrase"
        private const val MAX_BACKUP_BYTES = 16 * 1024 * 1024 + 1024
        private const val MAX_REDIRECTS = 3
        private val REDIRECT_CODES = setOf(301, 302, 307, 308)

        internal const val LEGACY_KDF_ITERATIONS = 65_536
        internal const val DEFAULT_KDF_ITERATIONS = 600_000
        internal const val MIN_KDF_ITERATIONS = 65_536
        internal const val MAX_KDF_ITERATIONS = 2_000_000
        private const val KDF_ID_PBKDF2_SHA256: Byte = 1
        private const val V2_HEADER_LEN = 4 + 1 + 4 + 16 + 12
        private const val GCM_TAG_BYTES = 16

        internal val MAGIC_V1 = byteArrayOf('N'.code.toByte(), 'F'.code.toByte(), 'V'.code.toByte(), 1)
        internal val MAGIC_V2 = byteArrayOf('N'.code.toByte(), 'F'.code.toByte(), 'V'.code.toByte(), 2)

        internal data class HttpResult(val code: Int, val body: ByteArray)

        private fun readBoundedBytes(stream: InputStream, maxBytes: Int): ByteArray {
            val out = ByteArrayOutputStream()
            val buf = ByteArray(8192)
            var total = 0
            while (true) {
                val n = stream.read(buf)
                if (n < 0) break
                total += n
                if (total > maxBytes) {
                    throw IllegalArgumentException("云端备份超过 16 MiB 上限")
                }
                out.write(buf, 0, n)
            }
            return out.toByteArray()
        }

        internal fun effectivePort(url: URL): Int {
            if (url.port > 0) return url.port
            return when (url.protocol.lowercase()) {
                "https" -> 443
                "http" -> 80
                else -> -1
            }
        }

        internal fun isSameOrigin(origin: URL, target: URL): Boolean {
            val p1 = effectivePort(origin)
            val p2 = effectivePort(target)
            if (p1 <= 0 || p1 != p2) return false
            return origin.protocol.equals(target.protocol, ignoreCase = true) &&
                origin.host.equals(target.host, ignoreCase = true)
        }

        internal fun resolveSameOriginRedirect(
            originUrl: URL,
            currentUrl: URL,
            locationHeader: String?,
            requireHttps: Boolean = true,
        ): URL {
            val loc = locationHeader?.trim().orEmpty()
            if (loc.isEmpty()) {
                throw IllegalStateException("WebDAV 重定向缺少 Location 头")
            }
            val next = URL(currentUrl, loc)
            if (requireHttps && !next.protocol.equals("https", ignoreCase = true)) {
                throw SecurityException("WebDAV 拒绝非 HTTPS 重定向")
            }
            if (!next.userInfo.isNullOrEmpty()) {
                throw SecurityException("WebDAV 重定向地址不允许携带凭据")
            }
            if (!isSameOrigin(originUrl, next)) {
                throw SecurityException("已拦截跨源重定向（${next.host}），拒绝发送 WebDAV 凭据")
            }
            return next
        }

        private fun openConn(
            url: URL,
            method: String,
            username: String,
            password: String,
            requireHttps: Boolean,
        ): HttpURLConnection {
            if (requireHttps && !url.protocol.equals("https", ignoreCase = true)) {
                throw SecurityException("WebDAV 仅支持 HTTPS 连接")
            }
            if (!url.userInfo.isNullOrEmpty()) {
                throw SecurityException("WebDAV 地址不允许内嵌凭据")
            }
            val conn = url.openConnection() as HttpURLConnection
            conn.instanceFollowRedirects = false
            conn.requestMethod = method
            conn.connectTimeout = 12_000
            conn.readTimeout = 15_000
            val auth = java.util.Base64.getEncoder()
                .encodeToString("$username:$password".toByteArray(Charsets.UTF_8))
            conn.setRequestProperty("Authorization", "Basic $auth")
            return conn
        }

        internal fun executeRequestWithSameOriginRedirects(
            initialUrlStr: String,
            method: String,
            username: String,
            password: String,
            body: ByteArray? = null,
            maxResponseBytes: Int = MAX_BACKUP_BYTES,
            requireHttps: Boolean = true,
        ): HttpResult {
            val originUrl = URL(initialUrlStr)
            if (requireHttps && !originUrl.protocol.equals("https", ignoreCase = true)) {
                throw SecurityException("WebDAV 仅支持 HTTPS 连接")
            }
            if (originUrl.host.isNullOrBlank()) {
                throw IllegalArgumentException("WebDAV 地址无效")
            }
            if (!originUrl.userInfo.isNullOrEmpty()) {
                throw SecurityException("WebDAV 地址不允许内嵌凭据")
            }

            var currentUrl = originUrl
            for (hop in 0..MAX_REDIRECTS) {
                val conn = openConn(currentUrl, method, username, password, requireHttps)
                try {
                    if (body != null) {
                        conn.doOutput = true
                        conn.setFixedLengthStreamingMode(body.size)
                        conn.setRequestProperty("Content-Type", "application/octet-stream")
                        conn.outputStream.use { it.write(body) }
                    }
                    val code = conn.responseCode
                    if (code in REDIRECT_CODES) {
                        if (hop >= MAX_REDIRECTS) {
                            throw IllegalStateException("WebDAV 重定向次数超过上限")
                        }
                        val location = conn.getHeaderField("Location")
                        currentUrl = resolveSameOriginRedirect(originUrl, currentUrl, location, requireHttps)
                        continue
                    }
                    if (method.equals("GET", ignoreCase = true) && code in 200..299) {
                        val declaredLen = conn.contentLengthLong
                        if (declaredLen > maxResponseBytes.toLong()) {
                            throw IllegalArgumentException("云端备份超过 16 MiB 上限")
                        }
                        val raw = conn.inputStream.use { readBoundedBytes(it, maxResponseBytes) }
                        return HttpResult(code, raw)
                    }
                    return HttpResult(code, ByteArray(0))
                } finally {
                    conn.disconnect()
                }
            }
            throw IllegalStateException("WebDAV 重定向次数超过上限")
        }

        private fun deriveKeyBytes(passphrase: String, salt: ByteArray, iterations: Int): ByteArray {
            val spec = PBEKeySpec(passphrase.toCharArray(), salt, iterations, 256)
            val factory = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
            return try {
                factory.generateSecret(spec).encoded
            } finally {
                spec.clearPassword()
            }
        }

        internal fun normalizeBackupUrlPath(base: String): String {
            val clean = base.trim()
            val hashIdx = clean.indexOf('#')
            val noFrag = if (hashIdx >= 0) clean.substring(0, hashIdx) else clean
            val qIdx = noFrag.indexOf('?')
            val pathPart = if (qIdx >= 0) noFrag.substring(0, qIdx) else noFrag
            val queryPart = if (qIdx >= 0) noFrag.substring(qIdx) else ""
            val normalizedPath = if (pathPart.endsWith(".enc", ignoreCase = true)) {
                pathPart
            } else {
                pathPart.trimEnd('/') + "/nfcvault_backup.enc"
            }
            return normalizedPath + queryPart
        }

        internal fun isSameServerOrigin(urlA: String, urlB: String): Boolean {
            val a = try { URL(urlA.trim()) } catch (_: Exception) { return false }
            val b = try { URL(urlB.trim()) } catch (_: Exception) { return false }
            return isSameOrigin(a, b)
        }

        internal fun encryptBlob(
            plain: ByteArray,
            passphrase: String,
            iterations: Int = DEFAULT_KDF_ITERATIONS,
        ): ByteArray {
            require(iterations in MIN_KDF_ITERATIONS..MAX_KDF_ITERATIONS) { "WebDAV 备份 KDF 迭代次数无效" }
            val rng = SecureRandom()
            val salt = ByteArray(16).also { rng.nextBytes(it) }
            val iv = ByteArray(12).also { rng.nextBytes(it) }
            val iterBytes = ByteBuffer.allocate(4).putInt(iterations).array()
            val header = ByteArrayOutputStream(V2_HEADER_LEN).apply {
                write(MAGIC_V2)
                write(KDF_ID_PBKDF2_SHA256.toInt())
                write(iterBytes)
                write(salt)
                write(iv)
            }.toByteArray()

            val keyBytes = deriveKeyBytes(passphrase, salt, iterations)
            val ct = try {
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(keyBytes, "AES"), GCMParameterSpec(128, iv))
                cipher.updateAAD(header)
                cipher.doFinal(plain)
            } finally {
                keyBytes.fill(0)
            }
            return ByteArrayOutputStream(header.size + ct.size).apply {
                write(header)
                write(ct)
            }.toByteArray()
        }

        internal fun encryptLegacyV1BlobForTest(plain: ByteArray, passphrase: String): ByteArray {
            val rng = SecureRandom()
            val salt = ByteArray(16).also { rng.nextBytes(it) }
            val iv = ByteArray(12).also { rng.nextBytes(it) }
            val keyBytes = deriveKeyBytes(passphrase, salt, LEGACY_KDF_ITERATIONS)
            val ct = try {
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(keyBytes, "AES"), GCMParameterSpec(128, iv))
                cipher.doFinal(plain)
            } finally {
                keyBytes.fill(0)
            }
            return ByteArrayOutputStream(MAGIC_V1.size + 28 + ct.size).apply {
                write(MAGIC_V1)
                write(salt)
                write(iv)
                write(ct)
            }.toByteArray()
        }

        internal fun readBlobVersionAndIterations(blob: ByteArray): Pair<Int, Int> {
            require(blob.size >= 4) { "密文格式无效" }
            val magic = blob.copyOfRange(0, 4)
            return when {
                magic.contentEquals(MAGIC_V2) -> {
                    require(blob.size >= V2_HEADER_LEN + GCM_TAG_BYTES) { "密文格式无效" }
                    val iterations = ByteBuffer.wrap(blob, 5, 4).int
                    2 to iterations
                }
                magic.contentEquals(MAGIC_V1) -> {
                    require(blob.size >= 4 + 28 + GCM_TAG_BYTES) { "密文格式无效" }
                    1 to LEGACY_KDF_ITERATIONS
                }
                else -> throw IllegalArgumentException("不是 NFCVault 加密备份")
            }
        }

        internal fun decryptBlob(blob: ByteArray, passphrase: String): ByteArray {
            require(blob.size >= 4) { "密文格式无效" }
            val magic = blob.copyOfRange(0, 4)
            if (magic.contentEquals(MAGIC_V2)) {
                require(blob.size >= V2_HEADER_LEN + GCM_TAG_BYTES) { "密文格式无效" }
                val kdfId = blob[4]
                require(kdfId == KDF_ID_PBKDF2_SHA256) { "不支持的 WebDAV 密钥派生算法" }
                val iterations = ByteBuffer.wrap(blob, 5, 4).int
                require(iterations in MIN_KDF_ITERATIONS..MAX_KDF_ITERATIONS) { "WebDAV 备份 KDF 参数无效" }
                val header = blob.copyOfRange(0, V2_HEADER_LEN)
                val salt = blob.copyOfRange(9, 25)
                val iv = blob.copyOfRange(25, 37)
                val keyBytes = deriveKeyBytes(passphrase, salt, iterations)
                return try {
                    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                    cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(keyBytes, "AES"), GCMParameterSpec(128, iv))
                    cipher.updateAAD(header)
                    cipher.doFinal(blob, V2_HEADER_LEN, blob.size - V2_HEADER_LEN)
                } finally {
                    keyBytes.fill(0)
                }
            }
            if (magic.contentEquals(MAGIC_V1)) {
                require(blob.size >= 4 + 28 + GCM_TAG_BYTES) { "密文格式无效" }
                val salt = blob.copyOfRange(4, 20)
                val iv = blob.copyOfRange(20, 32)
                val keyBytes = deriveKeyBytes(passphrase, salt, LEGACY_KDF_ITERATIONS)
                return try {
                    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                    cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(keyBytes, "AES"), GCMParameterSpec(128, iv))
                    cipher.doFinal(blob, 32, blob.size - 32)
                } finally {
                    keyBytes.fill(0)
                }
            }
            throw IllegalArgumentException("不是 NFCVault 加密备份")
        }
    }
}
