package com.nfcvault.app

import android.os.Bundle
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONArray
import org.json.JSONObject

/**
 * Dedicated non-exported trampoline Activity for:
 * 1. Home-screen pinned shortcuts created via ShortcutManagerCompat (MainActivity.ACTION_CARD_SHORTCUT).
 * 2. Quick Settings tile HCE activation when AppLock requires authentication (NfcQuickTileService.ACTION_TILE_START_HCE).
 * Only the system Launcher (via LauncherApps.startShortcut) or this app itself can launch this unexported component.
 */
class ShortcutTriggerActivity : AppCompatActivity() {

    private var executed = false
    private var unlockedByTrampoline = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val action = intent?.action
        val isTileStart = action == NfcQuickTileService.ACTION_TILE_START_HCE
        val isCardShortcut = action == MainActivity.ACTION_CARD_SHORTCUT
        if (!isTileStart && !isCardShortcut) {
            finishCleanly()
            return
        }

        val cardId = intent?.getStringExtra(EXTRA_CARD_ID)?.trim().orEmpty()
        val mode = intent?.getStringExtra(EXTRA_MODE)?.trim().orEmpty().ifEmpty { "trigger" }
        if (isCardShortcut && cardId.isEmpty()) {
            finishCleanly()
            return
        }

        val appLock = AppLockManager(applicationContext)
        if (appLock.requiresUnlockForAction(isSafeDeactivation = false)) {
            appLock.authenticateIfNeeded(
                activity = this,
                onUnlocked = {
                    unlockedByTrampoline = true
                    if (isTileStart) runTileStartOnce(appLock) else runShortcutOnce(cardId, mode, appLock)
                },
                onDenied = { reason, _ ->
                    Toast.makeText(applicationContext, reason, Toast.LENGTH_SHORT).show()
                    finishCleanly()
                },
                ephemeralUnlock = true,
            )
        } else {
            if (isTileStart) runTileStartOnce(appLock) else runShortcutOnce(cardId, mode, appLock)
        }
    }

    private fun runTileStartOnce(appLock: AppLockManager) {
        if (executed || isFinishing || isDestroyed) return
        executed = true

        val store = VaultStore(applicationContext)
        val target = NfcQuickTileService.resolveTargetCard(store)
        // Re-lock BEFORE emitting notification / widget / tile updates so locked surfaces never flash plaintext.
        if (unlockedByTrampoline) appLock.relockNow()
        if (target == null) {
            Toast.makeText(applicationContext, "暂无可模拟的 NDEF 卡片", Toast.LENGTH_SHORT).show()
            if (unlockedByTrampoline) {
                WalletWidgetProvider.requestUpdate(applicationContext)
                NfcQuickTileService.requestTileRefresh(applicationContext)
            }
        } else {
            NfcQuickTileService.activateCardForTile(applicationContext, store, target)
            val toastText = if (unlockedByTrampoline) "已开启 HCE 模拟" else "已开启模拟「${target.second.ifBlank { "NFC 贴纸" }}」"
            Toast.makeText(applicationContext, toastText, Toast.LENGTH_SHORT).show()
        }
        finishCleanly()
    }

    private fun runShortcutOnce(cardId: String, mode: String, appLock: AppLockManager) {
        if (executed || isFinishing || isDestroyed) return
        executed = true

        val store = VaultStore(applicationContext)
        val arr = try { JSONArray(store.getCardsJson()) } catch (_: Exception) { null }
        var target: JSONObject? = null
        if (arr != null) {
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                if (obj.optString("id") == cardId) {
                    target = obj
                    break
                }
            }
        }

        if (target == null) {
            Toast.makeText(applicationContext, "卡片已不存在", Toast.LENGTH_SHORT).show()
            if (unlockedByTrampoline) {
            appLock.relockNow()
            WalletWidgetProvider.requestUpdate(applicationContext)
            NfcQuickTileService.requestTileRefresh(applicationContext)
            HceKeepAliveService.refreshIfRunning(applicationContext)
        }
            finishCleanly()
            return
        }

        val kind = target.optString("kind", "")
        val name = target.optString("name", "NFC 卡片").ifBlank { "NFC 卡片" }

        // Re-lock BEFORE any action or notification/widget update so locked surfaces never flash plaintext.
        if (unlockedByTrampoline) appLock.relockNow()
        val maskToast = unlockedByTrampoline

        if (mode == "hce") {
            val ndef = target.optString("ndefBase64", "")
            if (ndef.isNotEmpty()) {
                store.setActiveHceCard(cardId, ndef, name)
                store.setTileKeepAliveActive(true)
                HceKeepAliveService.sync(applicationContext, store)
                HceKeepAliveService.notifyExternalHceStateChanged(applicationContext)
                Toast.makeText(applicationContext, if (maskToast) "已开启 HCE 模拟" else "已开启模拟「$name」", Toast.LENGTH_SHORT).show()
            } else {
                Toast.makeText(applicationContext, "该卡片无 HCE 数据", Toast.LENGTH_SHORT).show()
                if (maskToast) WalletWidgetProvider.requestUpdate(applicationContext)
            }
            finishCleanly()
            return
        }

        if (maskToast) {
            WalletWidgetProvider.requestUpdate(applicationContext)
            NfcQuickTileService.requestTileRefresh(applicationContext)
            HceKeepAliveService.refreshIfRunning(applicationContext)
        }
        if (kind == "auto") {
            val appCtx = applicationContext
            val launched = AutomationEngine.executeByCardId(
                appCtx,
                store,
                cardId,
                shortcutExecutor,
                suppressSettingsLaunch = maskToast,
            ) { res ->
                val msg = if (maskToast) {
                    if (res.optBoolean("ok")) "已触发组合自动化任务" else "组合自动化任务执行受限"
                } else {
                    res.optString("message", "已触发「$name」").ifBlank { "已触发「$name」" }
                }
                Toast.makeText(appCtx, msg, Toast.LENGTH_SHORT).show()
            }
            if (!launched) {
                Toast.makeText(appCtx, "未找到有效的自动化步骤", Toast.LENGTH_SHORT).show()
            }
        } else {
            val res = LocalTriggerEngine.trigger(
                applicationContext,
                target.optString("ndefBase64", ""),
                kind,
                target.optString("payloadText", target.optString("summary", "")),
                target.optString("wifiPass", ""),
                target.optString("uid", "")
            )
            val msg = if (maskToast) {
                if (res.optBoolean("ok")) "已触发卡片动作" else "触发受限"
            } else if (res.optBoolean("ok")) {
                "已通过桌面快捷方式触发「$name」"
            } else {
                res.optString("message", "触发失败").ifBlank { "触发失败" }
            }
            Toast.makeText(applicationContext, msg, Toast.LENGTH_SHORT).show()
        }
        finishCleanly()
    }

    override fun onDestroy() {
        AppLockManager(applicationContext).onHostDestroyed(this)
        super.onDestroy()
    }

    private fun finishCleanly() {
        finish()
        @Suppress("DEPRECATION")
        overridePendingTransition(0, 0)
    }

    companion object {
        const val EXTRA_CARD_ID = "shortcut_card_id"
        const val EXTRA_MODE = "shortcut_mode"
        private val shortcutExecutor get() = TrampolineExecutors.automation
    }
}
