package com.nfcvault.app

import android.content.Intent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.util.Log
import org.json.JSONArray

/**
 * 系统下拉控制中心快捷磁贴：
 * 一键开关已固定（或首张可模拟）NFC 卡片的后台 HCE 模拟，无需进入应用翻找卡包。
 */
class NfcQuickTileService : TileService() {

    override fun onStartListening() {
        super.onStartListening()
        refreshTile()
    }

    override fun onClick() {
        super.onClick()
        val store = VaultStore(applicationContext)
        val activeId = store.getActiveHceCardId()
        if (activeId.isNotEmpty()) {
            store.clearActiveHce()
            HceKeepAliveService.stop(applicationContext)
            HceKeepAliveService.notifyExternalHceStateChanged(applicationContext)
            refreshTile()
            return
        }

        val target = resolveTargetCard(store)
        if (target == null) {
            // No writable/emulatable NDEF card yet -> open app cleanly
            try {
                val intent = Intent(this, MainActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    val pi = android.app.PendingIntent.getActivity(
                        this, 2026, intent,
                        android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE
                    )
                    startActivityAndCollapse(pi)
                } else {
                    @Suppress("DEPRECATION")
                    startActivityAndCollapse(intent)
                }
            } catch (e: Exception) {
                Log.w(TAG, "Failed to open app from tile", e)
            }
            refreshTile()
            return
        }

        val (cardId, cardName, ndefBase64) = target
        store.setActiveHceCard(cardId, ndefBase64, cardName)
        if (!store.isBackgroundEmulationEnabled()) {
            store.setBackgroundEmulationEnabled(true)
        }
        HceKeepAliveService.sync(applicationContext, store)
        HceKeepAliveService.notifyExternalHceStateChanged(applicationContext)
        refreshTile()
    }

    private fun refreshTile() {
        val tile = qsTile ?: return
        val store = VaultStore(applicationContext)
        val activeId = store.getActiveHceCardId()
        val activeName = store.getActiveHceCardName()

        if (activeId.isNotEmpty()) {
            tile.state = Tile.STATE_ACTIVE
            tile.label = "NFC 模拟中"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                tile.subtitle = activeName.ifBlank { "NFC 贴纸" }
            }
        } else {
            val target = resolveTargetCard(store)
            tile.state = Tile.STATE_INACTIVE
            tile.label = "NFC 卡包"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                tile.subtitle = target?.second?.ifBlank { "点击开启模拟" } ?: "暂无可模拟卡"
            }
        }
        tile.updateTile()
    }

    private fun resolveTargetCard(store: VaultStore): Triple<String, String, String>? {
        val raw = store.getCardsJson()
        val arr = try { JSONArray(raw) } catch (_: Exception) { return null }
        val pinnedId = store.getQuickTileCardId()
        var firstNdef: Triple<String, String, String>? = null

        for (i in 0 until arr.length()) {
            val obj = arr.optJSONObject(i) ?: continue
            val id = obj.optString("id", "")
            val b64 = obj.optString("ndefBase64", "")
            if (id.isEmpty() || b64.isEmpty()) continue
            val name = obj.optString("name", "NFC 贴纸")
            val triple = Triple(id, name, b64)
            if (pinnedId.isNotEmpty() && id == pinnedId) return triple
            if (firstNdef == null) firstNdef = triple
        }
        return firstNdef
    }

    companion object {
        private const val TAG = "NfcQuickTileService"
    }
}
