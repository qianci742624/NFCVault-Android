package com.nfcvault.app

import java.util.UUID
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

internal interface VaultCipher {
    fun encrypt(plain: ByteArray): ByteArray
    fun decrypt(blob: ByteArray): ByteArray
}

/**
 * Authenticated envelope for local card vault persistence (`cards_v1.enc`):
 * Format: MAGIC("NVC1")[4] + ivLen[1] + iv[ivLen] + AES-256-GCM ciphertext+tag (header authenticated via AAD).
 */
internal object VaultStorageCodec {
    private val MAGIC = byteArrayOf('N'.code.toByte(), 'V'.code.toByte(), 'C'.code.toByte(), '1'.code.toByte())

    private fun buildHeader(iv: ByteArray): ByteArray {
        val header = ByteArray(MAGIC.size + 1 + iv.size)
        System.arraycopy(MAGIC, 0, header, 0, MAGIC.size)
        header[MAGIC.size] = iv.size.toByte()
        System.arraycopy(iv, 0, header, MAGIC.size + 1, iv.size)
        return header
    }

    fun sealWithKey(plain: ByteArray, key: SecretKey, explicitIv: ByteArray? = null): ByteArray {
        val header: ByteArray
        val ct: ByteArray
        if (explicitIv != null) {
            header = buildHeader(explicitIv)
            ct = CryptoPrimitives.aesGcmEncrypt(plain, key, explicitIv = explicitIv, aad = header).second
        } else {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key)
            val iv = cipher.iv
            require(iv != null && iv.size in 12..32) { "Invalid GCM IV length" }
            header = buildHeader(iv)
            cipher.updateAAD(header)
            ct = cipher.doFinal(plain)
        }
        return ByteArrayOutputStream(header.size + ct.size).apply {
            write(header)
            write(ct)
        }.toByteArray()
    }

    fun openWithKey(blob: ByteArray, key: SecretKey): ByteArray {
        require(blob.size > MAGIC.size + 1 + 12 + CryptoPrimitives.GCM_TAG_BYTES) { "加密卡库格式无效" }
        for (i in MAGIC.indices) {
            require(blob[i] == MAGIC[i]) { "加密卡库文件头无效" }
        }
        val ivLen = blob[MAGIC.size].toInt() and 0xFF
        require(ivLen in 12..32) { "加密卡库 IV 长度无效" }
        val headerLen = MAGIC.size + 1 + ivLen
        require(blob.size >= headerLen + CryptoPrimitives.GCM_TAG_BYTES) { "加密卡库密文不完整" }
        val header = blob.copyOfRange(0, headerLen)
        val iv = blob.copyOfRange(MAGIC.size + 1, headerLen)
        return CryptoPrimitives.aesGcmDecrypt(blob, headerLen, blob.size - headerLen, key, iv, aad = header)
    }
}

internal class AndroidKeystoreVaultCipher(
    private val keyAlias: String = KEY_ALIAS,
) : VaultCipher {
    private fun getOrCreateKey(): SecretKey {
        keyCache[keyAlias]?.let { return it }
        return synchronized(keyCacheLock) {
            keyCache[keyAlias]?.let { return@synchronized it }
            val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val existing = ks.getKey(keyAlias, null) as? SecretKey
            val resolved = existing ?: run {
                val keyGen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
                val spec = KeyGenParameterSpec.Builder(
                    keyAlias,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
                )
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build()
                keyGen.init(spec)
                keyGen.generateKey()
            }
            keyCache[keyAlias] = resolved
            resolved
        }
    }

    private fun evictCachedKey() {
        keyCache.remove(keyAlias)
    }

    override fun encrypt(plain: ByteArray): ByteArray = try {
        VaultStorageCodec.sealWithKey(plain, getOrCreateKey())
    } catch (e: GeneralSecurityException) {
        evictCachedKey()
        VaultStorageCodec.sealWithKey(plain, getOrCreateKey())
    }

    override fun decrypt(blob: ByteArray): ByteArray = try {
        VaultStorageCodec.openWithKey(blob, getOrCreateKey())
    } catch (e: GeneralSecurityException) {
        evictCachedKey()
        VaultStorageCodec.openWithKey(blob, getOrCreateKey())
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "nfcvault_cards_v1"
        private val keyCacheLock = Any()
        private val keyCache = java.util.concurrent.ConcurrentHashMap<String, SecretKey>()
    }
}

internal class AesGcmRawVaultCipher(private val key: SecretKey) : VaultCipher {
    private val rng = SecureRandom()
    override fun encrypt(plain: ByteArray): ByteArray {
        val iv = ByteArray(12).also { rng.nextBytes(it) }
        return VaultStorageCodec.sealWithKey(plain, key, iv)
    }

    override fun decrypt(blob: ByteArray): ByteArray =
        VaultStorageCodec.openWithKey(blob, key)
}

/**
 * Pure file-level encrypted storage & safe migration engine (testable on JVM without Android framework):
 * - Writes `cards_v1.enc` encrypted via Keystore AES-256-GCM (temp + fsync + atomic rename).
 * - Automatically migrates legacy plaintext `cards_v1.json`: encrypt -> fsync -> atomic rename ->
 *   read-back decrypt & verify byte-for-byte equality -> ONLY then delete `cards_v1.json`.
 * - Any failure during migration removes partial temp/enc artifacts and preserves `cards_v1.json` untouched.
 */
internal class VaultCardStorage(
    private val dir: File,
    private val cipherFactory: () -> VaultCipher,
    private val atomicReplace: (File, File) -> Unit = ::defaultAtomicReplace,
    private val deleteFile: (File) -> Boolean = { it.delete() },
) {
    internal enum class MigrationStatus {
        NOT_NEEDED,
        COMPLETED,
        LEGACY_CLEANUP_PENDING,
        FAILED,
    }

    internal val encFile = File(dir, "cards_v1.enc")
    internal val encBackupFile = File(dir, "cards_v1.enc.bak")
    internal val legacyPlainFile = File(dir, "cards_v1.json")

    @Volatile
    internal var lastMigrationStatus: MigrationStatus = MigrationStatus.NOT_NEEDED
        private set

    private fun safeLogWarn(msg: String, e: Throwable) {
        try {
            Log.w(TAG, msg, e)
        } catch (_: Throwable) {
            // Pure JVM unit test environment where android.util.Log is not mocked
        }
    }

    private fun writeBytesAtomically(target: File, bytes: ByteArray) {
        val temp = File(target.parentFile, "${target.name}.${UUID.randomUUID()}.tmp")
        try {
            temp.outputStream().use { out ->
                out.write(bytes)
                out.fd.sync()
            }
            atomicReplace(temp, target)
        } catch (e: Throwable) {
            temp.delete()
            throw e
        }
    }

    private fun cleanupLegacyPlaintextLocked(): Boolean {
        if (!legacyPlainFile.exists()) return true
        val deleted = try {
            deleteFile(legacyPlainFile)
        } catch (e: Throwable) {
            safeLogWarn("Legacy plaintext cards_v1.json deletion threw exception", e)
            false
        }
        val gone = deleted && !legacyPlainFile.exists()
        if (!gone) {
            lastMigrationStatus = MigrationStatus.LEGACY_CLEANUP_PENDING
            safeLogWarn(
                "Legacy plaintext cards_v1.json could not be deleted; will retry cleanup on next access",
                IllegalStateException("delete returned false"),
            )
        }
        return gone
    }

    internal fun recoverBackupIfNeeded(): Boolean = synchronized(vaultFileLock) {
        if (encFile.isFile || !encBackupFile.isFile) return@synchronized false
        try {
            try {
                android.system.Os.rename(encBackupFile.path, encFile.path)
            } catch (_: Throwable) {
                if (!encBackupFile.renameTo(encFile)) {
                    throw java.io.IOException("无法从备份恢复卡库文件")
                }
            }
            encFile.isFile
        } catch (e: Throwable) {
            safeLogWarn("Failed to recover cards_v1.enc from backup", e)
            false
        }
    }

    internal fun migrateLegacyPlaintextIfNeeded(): Boolean = synchronized(vaultFileLock) {
        recoverBackupIfNeeded()
        // Retry cleanup if encrypted vault already exists while legacy plaintext still lingers on disk.
        if (encFile.isFile) {
            if (legacyPlainFile.isFile) {
                val cleaned = cleanupLegacyPlaintextLocked()
                if (cleaned) lastMigrationStatus = MigrationStatus.COMPLETED
                return@synchronized cleaned
            }
            lastMigrationStatus = MigrationStatus.NOT_NEEDED
            return@synchronized false
        }
        if (!legacyPlainFile.isFile) {
            lastMigrationStatus = MigrationStatus.NOT_NEEDED
            return@synchronized false
        }
        var createdEnc = false
        try {
            val plainText = legacyPlainFile.readText(Charsets.UTF_8)
            if (plainText.isBlank()) return@synchronized false
            JSONArray(plainText)
            val cipher = cipherFactory()
            val encrypted = cipher.encrypt(plainText.toByteArray(Charsets.UTF_8))
            writeBytesAtomically(encFile, encrypted)
            createdEnc = true
            val roundTrip = String(cipher.decrypt(encFile.readBytes()), Charsets.UTF_8)
            if (roundTrip != plainText) {
                deleteFile(encFile)
                throw IllegalStateException("卡库加密迁移回读校验不一致，已回退保留明文")
            }
            val cleaned = cleanupLegacyPlaintextLocked()
            if (cleaned) {
                lastMigrationStatus = MigrationStatus.COMPLETED
                true
            } else {
                lastMigrationStatus = MigrationStatus.LEGACY_CLEANUP_PENDING
                false
            }
        } catch (e: Throwable) {
            if (createdEnc && legacyPlainFile.isFile) {
                deleteFile(encFile)
            }
            lastMigrationStatus = MigrationStatus.FAILED
            safeLogWarn("Card vault encryption migration failed; keeping legacy plaintext", e)
            false
        }
    }

    internal fun hasAnyVaultFile(): Boolean = synchronized(vaultFileLock) {
        recoverBackupIfNeeded()
        encFile.isFile || encBackupFile.isFile || legacyPlainFile.isFile
    }

    internal fun readCardsRawStrict(): String = synchronized(vaultFileLock) {
        recoverBackupIfNeeded()
        migrateLegacyPlaintextIfNeeded()
        if (encFile.isFile) {
            val cipher = cipherFactory()
            val text = String(cipher.decrypt(encFile.readBytes()), Charsets.UTF_8)
            if (text.isBlank()) throw IllegalStateException("卡库文件为空")
            JSONArray(text)
            if (encBackupFile.isFile) runCatching { deleteFile(encBackupFile) }
            return@synchronized text
        }
        if (legacyPlainFile.isFile) {
            val text = legacyPlainFile.readText(Charsets.UTF_8)
            if (text.isBlank()) throw IllegalStateException("卡库文件为空")
            JSONArray(text)
            return@synchronized text
        }
        throw IllegalStateException("卡库文件异常缺失")
    }

    internal fun readCardsJsonOrError(initialized: Boolean): String = synchronized(vaultFileLock) {
        recoverBackupIfNeeded()
        migrateLegacyPlaintextIfNeeded()
        if (!hasAnyVaultFile()) {
            return@synchronized if (initialized) {
                "__NFCVAULT_READ_ERROR__:卡库文件异常缺失（已启用只读保护）"
            } else {
                "[]"
            }
        }
        try {
            if (encFile.isFile) {
                val cipher = cipherFactory()
                val text = String(cipher.decrypt(encFile.readBytes()), Charsets.UTF_8)
                if (encBackupFile.isFile) runCatching { deleteFile(encBackupFile) }
                text
            } else {
                legacyPlainFile.readText(Charsets.UTF_8)
            }
        } catch (e: Exception) {
            "__NFCVAULT_READ_ERROR__:${e.message ?: "IO"}"
        }
    }

    internal fun writeCardsJson(json: String): Boolean = synchronized(vaultFileLock) {
        recoverBackupIfNeeded()
        val normalized = try {
            JSONArray(json).toString()
        } catch (_: Exception) {
            return@synchronized false
        }
        val plainBytes = normalized.toByteArray(Charsets.UTF_8)
        try {
            val cipher = cipherFactory()
            val encrypted = cipher.encrypt(plainBytes)
            writeBytesAtomically(encFile, encrypted)
            if (legacyPlainFile.isFile) {
                cleanupLegacyPlaintextLocked()
            }
            true
        } catch (e: Throwable) {
            // Fail-closed: never silently downgrade new vault writes to plaintext on encryption failure.
            safeLogWarn("Encrypted card vault write failed (fail-closed; plaintext fallback disabled)", e)
            false
        }
    }

    companion object {
        private const val TAG = "VaultCardStorage"
        internal val vaultFileLock = Any()

        internal fun defaultAtomicReplace(tmp: File, dst: File) {
            try {
                android.system.Os.rename(tmp.path, dst.path)
                return
            } catch (_: Throwable) {
                // Fall back to backup-and-rollback replacement when Os.rename is unavailable or fails.
            }
            replaceWithBackupRollback(tmp, dst)
        }

        internal fun replaceWithBackupRollback(
            tmp: File,
            dst: File,
            renameOp: (File, File) -> Boolean = { src, target -> src.renameTo(target) },
            deleteOp: (File) -> Boolean = { f -> f.delete() },
        ) {
            if (!dst.exists()) {
                if (!renameOp(tmp, dst)) {
                    throw java.io.IOException("无法重命名临时卡库文件")
                }
                return
            }
            val backup = File(dst.parentFile, "${dst.name}.bak")
            if (backup.exists() && !deleteOp(backup)) {
                throw java.io.IOException("无法清理旧卡库备份，已中止替换以保护原数据")
            }
            if (!renameOp(dst, backup)) {
                throw java.io.IOException("无法备份旧卡库文件，已中止替换以保护原数据")
            }
            if (!renameOp(tmp, dst)) {
                val restored = renameOp(backup, dst)
                throw java.io.IOException(
                    if (restored) "无法安装新卡库文件，已回滚恢复旧卡库"
                    else "无法安装新卡库文件且回滚失败，备份保留于 ${backup.name}"
                )
            }
            deleteOp(backup)
        }
    }
}

class VaultStore(context: Context) {

    private val appContext = context.applicationContext

    private val prefs = context.getSharedPreferences("nfc_vault_prefs", Context.MODE_PRIVATE)
    private val cardStorage = VaultCardStorage(
        dir = context.filesDir,
        cipherFactory = { AndroidKeystoreVaultCipher() },
    )

    fun isVaultInitialized(): Boolean = prefs.getBoolean(KEY_VAULT_INITIALIZED, false)

    fun hasPendingLegacyPlaintextCleanup(): Boolean = synchronized(VaultCardStorage.vaultFileLock) {
        cardStorage.encFile.isFile && cardStorage.legacyPlainFile.isFile
    }

    private fun markVaultInitialized() {
        if (!prefs.getBoolean(KEY_VAULT_INITIALIZED, false)) {
            prefs.edit().putBoolean(KEY_VAULT_INITIALIZED, true).commit()
        }
    }

    fun snapshot(): String = synchronized(VaultCardStorage.vaultFileLock) {
        cardStorage.migrateLegacyPlaintextIfNeeded()
        if (!cardStorage.hasAnyVaultFile()) {
            if (isVaultInitialized()) {
                throw IllegalStateException("卡库文件异常缺失")
            }
            return@synchronized "[]"
        }
        markVaultInitialized()
        cardStorage.readCardsRawStrict()
    }

    fun findCardById(cardId: String): JSONObject? = findCardByIdInJson(getCardsJson(), cardId)

    fun getCardsJson(): String = synchronized(VaultCardStorage.vaultFileLock) {
        val raw = cardStorage.readCardsJsonOrError(isVaultInitialized())
        if (cardStorage.hasAnyVaultFile()) {
            markVaultInitialized()
        }
        raw
    }

    fun saveCardsJson(json: String): Boolean {
        val ok = synchronized(VaultCardStorage.vaultFileLock) {
            val wrote = cardStorage.writeCardsJson(json)
            if (wrote) markVaultInitialized()
            wrote
        }
        if (ok) {
            WalletWidgetProvider.requestUpdate(appContext)
        }
        return ok
    }

    fun getActiveHceCardId(): String = prefs.getString(KEY_ACTIVE_HCE_ID, "") ?: ""

    fun getActiveHceCardName(): String = prefs.getString(KEY_ACTIVE_HCE_NAME, "") ?: ""

    fun setActiveHceCard(cardId: String, ndefBase64: String, cardName: String = "") {
        prefs.edit()
            .putString(KEY_ACTIVE_HCE_ID, cardId)
            .putString(KEY_ACTIVE_HCE_NAME, cardName)
            .putString(KEY_ACTIVE_HCE_NDEF, ndefBase64)
            .apply()
    }

    fun clearActiveHce() {
        prefs.edit()
            .remove(KEY_ACTIVE_HCE_ID)
            .remove(KEY_ACTIVE_HCE_NAME)
            .remove(KEY_ACTIVE_HCE_NDEF)
            .remove(KEY_TILE_KEEP_ALIVE)
            .apply()
    }

    fun isBackgroundEmulationEnabled(): Boolean = prefs.getBoolean(KEY_BG_EMULATION, false)
    fun setBackgroundEmulationEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(KEY_BG_EMULATION, enabled).apply()
    }

    fun isTileKeepAliveActive(): Boolean = prefs.getBoolean(KEY_TILE_KEEP_ALIVE, false)
    fun setTileKeepAliveActive(active: Boolean) {
        prefs.edit().putBoolean(KEY_TILE_KEEP_ALIVE, active).apply()
    }
    fun shouldKeepHceAlive(): Boolean =
        getActiveHceCardId().isNotEmpty() && (isBackgroundEmulationEnabled() || isTileKeepAliveActive())

    fun isStopHceOnLockEnabled(): Boolean = prefs.getBoolean(KEY_STOP_HCE_ON_LOCK, false)
    fun setStopHceOnLockEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(KEY_STOP_HCE_ON_LOCK, enabled).apply()
    }

    fun isHapticEnabled(): Boolean = prefs.getBoolean(KEY_HAPTIC_ENABLED, true)
    fun getHapticPreferenceState(): Int {
        if (!prefs.contains(KEY_HAPTIC_ENABLED)) return -1
        return if (prefs.getBoolean(KEY_HAPTIC_ENABLED, true)) 1 else 0
    }
    fun setHapticEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(KEY_HAPTIC_ENABLED, enabled).apply()
    }

    fun getActiveHceNdefBase64(): String = prefs.getString(KEY_ACTIVE_HCE_NDEF, "") ?: ""

    fun getActiveHceNdefBytes(): ByteArray? {
        val b64 = getActiveHceNdefBase64()
        if (b64.isEmpty()) return null
        return try {
            Base64.decode(b64, Base64.DEFAULT)
        } catch (_: Exception) {
            null
        }
    }

    fun getActiveRootUid(): String = prefs.getString(KEY_ACTIVE_ROOT_UID, "") ?: ""
    fun getActiveRootCardId(): String = prefs.getString(KEY_ACTIVE_ROOT_CARD_ID, "") ?: ""
    fun getActiveRootTargetPath(): String = prefs.getString(KEY_ACTIVE_ROOT_PATH, "") ?: ""

    fun setActiveRootState(cardId: String, uid: String, targetPath: String) {
        prefs.edit()
            .putString(KEY_ACTIVE_ROOT_CARD_ID, cardId)
            .putString(KEY_ACTIVE_ROOT_UID, uid)
            .putString(KEY_ACTIVE_ROOT_PATH, targetPath)
            .apply()
    }

    fun clearActiveRootState() {
        prefs.edit()
            .remove(KEY_ACTIVE_ROOT_CARD_ID)
            .remove(KEY_ACTIVE_ROOT_UID)
            .remove(KEY_ACTIVE_ROOT_PATH)
            .apply()
    }

    fun getPreferredConfigPath(): String = prefs.getString(KEY_PREFERRED_CONF, "") ?: ""
    fun setPreferredConfigPath(path: String) {
        prefs.edit().putString(KEY_PREFERRED_CONF, path.trim()).apply()
    }

    fun getSyncSakEnabled(): Boolean = prefs.getBoolean(KEY_SYNC_SAK, false)
    fun setSyncSakEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(KEY_SYNC_SAK, enabled).apply()
    }

    fun getAcceptedDisclaimerVersion(): String = prefs.getString(KEY_DISCLAIMER_VERSION, "") ?: ""
    fun setAcceptedDisclaimerVersion(version: String) {
        prefs.edit().putString(KEY_DISCLAIMER_VERSION, version.trim()).apply()
    }

    fun getQuickTileCardId(): String = prefs.getString(KEY_QUICK_TILE_CARD_ID, "") ?: ""
    fun setQuickTileCardId(cardId: String) {
        prefs.edit().putString(KEY_QUICK_TILE_CARD_ID, cardId.trim()).apply()
    }

    fun getSyncFullRfEnabled(): Boolean = prefs.getBoolean(KEY_SYNC_FULL_RF, false)
    fun setSyncFullRfEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(KEY_SYNC_FULL_RF, enabled).apply()
    }

    fun isCustomApduEnabled(): Boolean = prefs.getBoolean(KEY_CUSTOM_APDU_ENABLED, false)
    fun setCustomApduEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(KEY_CUSTOM_APDU_ENABLED, enabled).apply()
    }

    fun getCustomApduRulesJson(): String = prefs.getString(KEY_CUSTOM_APDU_RULES, "[]") ?: "[]"
    fun setCustomApduRulesJson(json: String) {
        prefs.edit().putString(KEY_CUSTOM_APDU_RULES, json).apply()
    }

    fun getCustomHceAidsJson(): String = prefs.getString(KEY_CUSTOM_HCE_AIDS, "[]") ?: "[]"
    fun setCustomHceAidsJson(json: String) {
        prefs.edit().putString(KEY_CUSTOM_HCE_AIDS, json).apply()
    }

    fun getM1CustomKeysJson(): String = prefs.getString(KEY_M1_CUSTOM_KEYS, "[]") ?: "[]"

    fun getM1CustomKeysList(): List<String> {
        val arr = try { JSONArray(getM1CustomKeysJson()) } catch (_: Exception) { return emptyList() }
        val out = mutableListOf<String>()
        for (i in 0 until arr.length()) {
            val raw = arr.opt(i) as? String ?: continue
            val k = NdefHceService.parseStrictHexBytesString(raw) ?: continue
            if (k.length == 12) out.add(k)
        }
        return out.distinct()
    }

    fun setM1CustomKeys(keys: List<String>, useDefaults: Boolean): Boolean {
        val clean = keys.mapNotNull { NdefHceService.parseStrictHexBytesString(it) }
            .filter { it.length == 12 }
            .distinct()
            .take(512)
        prefs.edit()
            .putString(KEY_M1_CUSTOM_KEYS, JSONArray(clean).toString())
            .putBoolean(KEY_M1_USE_DEFAULTS, useDefaults)
            .apply()
        return true
    }

    fun isM1UseDefaultKeys(): Boolean = prefs.getBoolean(KEY_M1_USE_DEFAULTS, true)

    companion object {
        internal fun findCardByIdInArray(arr: JSONArray, cardId: String): JSONObject? {
            if (cardId.isBlank()) return null
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                if (obj.optString("id") == cardId) return obj
            }
            return null
        }

        internal fun findCardByIdInJson(cardsJson: String, cardId: String): JSONObject? {
            if (cardId.isBlank()) return null
            val arr = try { JSONArray(cardsJson) } catch (_: Exception) { return null }
            return findCardByIdInArray(arr, cardId)
        }
        private const val KEY_ACTIVE_HCE_ID = "active_hce_id"
        private const val KEY_ACTIVE_HCE_NDEF = "active_hce_ndef"
        private const val KEY_ACTIVE_ROOT_CARD_ID = "active_root_card_id"
        private const val KEY_ACTIVE_ROOT_UID = "active_root_uid"
        private const val KEY_ACTIVE_ROOT_PATH = "active_root_path"
        private const val KEY_PREFERRED_CONF = "preferred_conf_path"
        private const val KEY_SYNC_SAK = "sync_sak_enabled"
        private const val KEY_SYNC_FULL_RF = "sync_full_rf_enabled"
        private const val KEY_ACTIVE_HCE_NAME = "active_hce_name"
        private const val KEY_BG_EMULATION = "bg_emulation_enabled"
        private const val KEY_STOP_HCE_ON_LOCK = "stop_hce_on_lock"
        private const val KEY_HAPTIC_ENABLED = "haptic_enabled"
        private const val KEY_DISCLAIMER_VERSION = "disclaimer_accepted_version"
        private const val KEY_QUICK_TILE_CARD_ID = "quick_tile_card_id"
        private const val KEY_CUSTOM_APDU_ENABLED = "custom_apdu_enabled"
        private const val KEY_CUSTOM_APDU_RULES = "custom_apdu_rules_json"
        private const val KEY_CUSTOM_HCE_AIDS = "custom_hce_aids_json"
        private const val KEY_M1_CUSTOM_KEYS = "m1_custom_keys_json"
        private const val KEY_M1_USE_DEFAULTS = "m1_use_default_keys"
        private const val KEY_VAULT_INITIALIZED = "vault_initialized"
        private const val KEY_TILE_KEEP_ALIVE = "tile_hce_keep_alive"
    }
}
