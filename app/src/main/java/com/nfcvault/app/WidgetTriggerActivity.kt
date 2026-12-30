package com.nfcvault.app

import android.os.Bundle
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONArray
import org.json.JSONObject

/**
 * Invisible zero-chrome trampoline Activity for desktop widget card clicks:
 * - Stopping active HCE is a safe deactivation and requires no authentication or vault read.
 * - Starting HCE or executing local automation requires passing AppLockManager when locked,
 *   then re-reads and re-verifies the target card before executing.
 */
class WidgetTriggerActivity : AppCompatActivity() {

    private var executed = false
    private var unlockedByTrampoline = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val cardId = intent?.getStringExtra(EXTRA_CARD_ID)?.trim().orEmpty()
        if (cardId.isEmpty()) {
            finishCleanly()
            return
        }

        val store = VaultStore(applicationContext)
        val activeHceId = store.getActiveHceCardId()
        if (activeHceId.isNotEmpty() && activeHceId == cardId) {
            // Safe deactivation: never reads cards_v1.json or exposes card name while locked.
            store.clearActiveHce()
            HceKeepAliveService.stop(applicationContext)
            HceKeepAliveService.notifyExternalHceStateChanged(applicationContext)
            Toast.makeText(applicationContext, "已停止 HCE 模拟", Toast.LENGTH_SHORT).show()
            finishCleanly()
            return
        }

        val appLock = AppLockManager(applicationContext)
        if (appLock.requiresUnlockForAction(isSafeDeactivation = false)) {
            appLock.authenticateIfNeeded(
                activity = this,
                onUnlocked = {
                    unlockedByTrampoline = true
                    executeProtectedAction(cardId, appLock)
                },
                onDenied = { reason, _ ->
                    Toast.makeText(applicationContext, reason, Toast.LENGTH_SHORT).show()
                    finishCleanly()
                },
                ephemeralUnlock = true,
            )
        } else {
            executeProtectedAction(cardId, appLock)
        }
    }

    private fun executeProtectedAction(cardId: String, appLock: AppLockManager) {
        if (executed || isFinishing || isDestroyed) return
        executed = true

        val store = VaultStore(applicationContext)
        // Re-read cards fresh after authentication and re-verify card ID, type, and action.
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
            if (unlockedByTrampoline) appLock.relockNow()
            WalletWidgetProvider.requestUpdate(applicationContext)
            NfcQuickTileService.requestTileRefresh(applicationContext)
            HceKeepAliveService.refreshIfRunning(applicationContext)
            finishCleanly()
            return
        }

        // Re-lock BEFORE emitting HCE notification / widget / tile updates so locked surfaces never flash plaintext.
        if (unlockedByTrampoline) appLock.relockNow()

        val kind = target.optString("kind", "")
        val name = target.optString("name", "NFC 卡片").ifBlank { "NFC 卡片" }
        val maskToast = unlockedByTrampoline || appLock.requiresUnlockForAction(isSafeDeactivation = false)
        if (kind == "auto") {
            val appCtx = applicationContext
            val launched = AutomationEngine.executeByCardId(
                appCtx,
                store,
                cardId,
                widgetExecutor,
                suppressSettingsLaunch = maskToast,
            ) { res ->
                val msg = if (maskToast) {
                    if (res.optBoolean("ok")) "已触发组合自动化任务" else "组合自动化任务执行受限"
                } else {
                    res.optString("message", "已触发「$name」")
                }
                Toast.makeText(appCtx, msg, Toast.LENGTH_SHORT).show()
            }
            if (!launched) {
                Toast.makeText(appCtx, "未找到有效的自动化步骤", Toast.LENGTH_SHORT).show()
            }
            WalletWidgetProvider.requestUpdate(appCtx)
        } else {
            val currentActive = store.getActiveHceCardId()
            val ndef = target.optString("ndefBase64", "")
            if (currentActive == cardId) {
                store.clearActiveHce()
                HceKeepAliveService.stop(applicationContext)
                HceKeepAliveService.notifyExternalHceStateChanged(applicationContext)
                Toast.makeText(applicationContext, if (maskToast) "已停止 HCE 模拟" else "已停止模拟「$name」", Toast.LENGTH_SHORT).show()
            } else if (ndef.isNotEmpty()) {
                store.setActiveHceCard(cardId, ndef, name)
                store.setTileKeepAliveActive(true)
                HceKeepAliveService.sync(applicationContext, store)
                HceKeepAliveService.notifyExternalHceStateChanged(applicationContext)
                Toast.makeText(applicationContext, if (maskToast) "已开启 HCE 模拟" else "已开启模拟「$name」", Toast.LENGTH_SHORT).show()
            } else {
                Toast.makeText(applicationContext, "该卡片无 HCE 数据", Toast.LENGTH_SHORT).show()
                WalletWidgetProvider.requestUpdate(applicationContext)
            }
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
        const val EXTRA_CARD_ID = "widget_card_id"
        private val widgetExecutor get() = TrampolineExecutors.automation
    }
}
