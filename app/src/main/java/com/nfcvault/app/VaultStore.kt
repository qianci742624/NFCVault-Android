package com.nfcvault.app

import android.content.Context
import android.util.Base64
import org.json.JSONArray
import java.io.File

class VaultStore(context: Context) {

    private val appContext = context.applicationContext

    private val prefs = context.getSharedPreferences("nfc_vault_prefs", Context.MODE_PRIVATE)
    private val cardsFile = File(context.filesDir, "cards_v1.json")

    fun isVaultInitialized(): Boolean = prefs.getBoolean(KEY_VAULT_INITIALIZED, false)

    private fun markVaultInitialized() {
        if (!prefs.getBoolean(KEY_VAULT_INITIALIZED, false)) {
            prefs.edit().putBoolean(KEY_VAULT_INITIALIZED, true).apply()
        }
    }

    @Synchronized
    fun snapshot(): String {
        if (!cardsFile.exists()) {
            if (isVaultInitialized()) {
                throw IllegalStateException("卡库文件异常缺失")
            }
            return "[]"
        }
        markVaultInitialized()
        val text = cardsFile.readText(Charsets.UTF_8)
        if (text.isBlank()) throw IllegalStateException("卡库文件为空")
        JSONArray(text)
        return text
    }

    @Synchronized
    fun getCardsJson(): String {
        if (!cardsFile.isFile) {
            return if (isVaultInitialized()) {
                "__NFCVAULT_READ_ERROR__:卡库文件异常缺失（已启用只读保护）"
            } else {
                "[]"
            }
        }
        markVaultInitialized()
        return try {
            cardsFile.readText(Charsets.UTF_8)
        } catch (e: Exception) {
            "__NFCVAULT_READ_ERROR__:${e.message ?: "IO"}"
        }
    }

    @Synchronized
    fun saveCardsJson(json: String): Boolean {
        return try {
            val arr = JSONArray(json)
            val temp = File(cardsFile.parentFile, "cards_v1.tmp")
            temp.outputStream().use { it.write(arr.toString().toByteArray()); it.fd.sync() }
            android.system.Os.rename(temp.path, cardsFile.path)
            markVaultInitialized()
            WalletWidgetProvider.requestUpdate(appContext)
            true
        } catch (_: Exception) {
            false
        }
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
            .apply()
    }

    fun isBackgroundEmulationEnabled(): Boolean = prefs.getBoolean(KEY_BG_EMULATION, false)
    fun setBackgroundEmulationEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(KEY_BG_EMULATION, enabled).apply()
    }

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

    fun getActiveHceNdefBytes(): ByteArray? {
        val b64 = prefs.getString(KEY_ACTIVE_HCE_NDEF, "") ?: ""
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
            val k = arr.optString(i, "").replace(Regex("[^0-9a-fA-F]"), "").uppercase()
            if (k.length == 12) out.add(k)
        }
        return out.distinct()
    }

    fun setM1CustomKeys(keys: List<String>, useDefaults: Boolean): Boolean {
        val clean = keys.map { it.replace(Regex("[^0-9a-fA-F]"), "").uppercase() }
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
    }
}
