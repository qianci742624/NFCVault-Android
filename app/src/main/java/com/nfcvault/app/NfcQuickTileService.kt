package com.nfcvault.app

import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import java.util.concurrent.atomic.AtomicLong
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.util.Log
import org.json.JSONArray

/**
 * 系统下拉控制中心快捷磁贴：
 * - 关闭正在运行的 HCE 为安全动作，无需解锁应用锁，也不泄露卡名；
 * - 开启 HCE 在启用应用锁且当前需验证时，先拉起非导出的受保护认证页，验证通过后再重新读卡并开启。
 */
class NfcQuickTileService : TileService() {

    private val mainHandler by lazy { Handler(Looper.getMainLooper()) }
    private val refreshSeq = AtomicLong(0L)

    override fun onStartListening() {
        super.onStartListening()
        refreshTile()
    }

    override fun onStopListening() {
        refreshSeq.incrementAndGet()
        super.onStopListening()
    }

    override fun onClick() {
        super.onClick()
        val store = VaultStore(applicationContext)
        val activeId = store.getActiveHceCardId()
        if (activeId.isNotEmpty()) {
            // Safe deactivation: allowed even when AppLock is active.
            store.clearActiveHce()
            HceKeepAliveService.stop(applicationContext)
            HceKeepAliveService.notifyExternalHceStateChanged(applicationContext)
            HceKeepAliveService.onStoppedFromNotification?.invoke()
            refreshTile()
            return
        }

        val runStartFlow = {
            val appLock = AppLockManager(applicationContext)
            if (appLock.requiresUnlockForAction(isSafeDeactivation = false)) {
                val unlockIntent = Intent(this, ShortcutTriggerActivity::class.java).apply {
                    action = ACTION_TILE_START_HCE
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                }
                launchActivityFromTile(unlockIntent, 2027)
                refreshTile()
            } else {
                val appCtx = applicationContext
                TrampolineExecutors.shared.execute {
                    val target = resolveTargetCard(store)
                    mainHandler.post {
                        if (store.getActiveHceCardId().isNotEmpty()) {
                            refreshTile()
                            return@post
                        }
                        if (isLocked || appLock.requiresUnlockForAction(isSafeDeactivation = false)) {
                            val unlockIntent = Intent(this, ShortcutTriggerActivity::class.java).apply {
                                action = ACTION_TILE_START_HCE
                                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                            }
                            launchActivityFromTile(unlockIntent, 2027)
                            refreshTile()
                            return@post
                        }
                        if (target == null) {
                            val intent = Intent(this, MainActivity::class.java).apply {
                                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            }
                            launchActivityFromTile(intent, 2026)
                        } else {
                            activateCardForTile(appCtx, store, target)
                        }
                        refreshTile()
                    }
                }
            }
        }

        if (isLocked) {
            unlockAndRun { runStartFlow() }
        } else {
            runStartFlow()
        }
    }

    private fun launchActivityFromTile(intent: Intent, requestCode: Int) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                val pi = PendingIntent.getActivity(
                    this,
                    requestCode,
                    intent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
                startActivityAndCollapse(pi)
            } else {
                @Suppress("DEPRECATION")
                startActivityAndCollapse(intent)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Failed to launch activity from tile", e)
        }
    }

    private fun refreshTile() {
        val tile = qsTile ?: return
        val store = VaultStore(applicationContext)
        val locked = isLocked || AppLockManager(applicationContext).requiresUnlockForAction(isSafeDeactivation = false)
        val activeId = store.getActiveHceCardId()
        val activeName = store.getActiveHceCardName()

        if (activeId.isNotEmpty()) {
            tile.state = Tile.STATE_ACTIVE
            tile.label = "NFC 模拟中"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                tile.subtitle = if (locked) "轻点停止模拟" else activeName.ifBlank { "NFC 贴纸" }
            }
        } else if (locked) {
            tile.state = Tile.STATE_INACTIVE
            tile.label = "NFC 卡包"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                tile.subtitle = "已锁定 · 验证后开启"
            }
        } else {
            val token = refreshSeq.incrementAndGet()
            tile.state = Tile.STATE_INACTIVE
            tile.label = "NFC 卡包"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && tile.subtitle.isNullOrBlank()) {
                tile.subtitle = "点击开启模拟"
            }
            tile.updateTile()
            val appCtx = applicationContext
            try {
                TrampolineExecutors.shared.execute {
                    val target = resolveTargetCard(VaultStore(appCtx))
                    val sub = target?.second?.ifBlank { "点击开启模拟" } ?: "暂无可模拟卡"
                    mainHandler.post {
                        if (refreshSeq.get() != token) return@post
                        val liveTile = qsTile ?: return@post
                        val liveStore = VaultStore(appCtx)
                        if (liveStore.getActiveHceCardId().isNotEmpty()) return@post
                        if (isLocked || AppLockManager(appCtx).requiresUnlockForAction(isSafeDeactivation = false)) return@post
                        liveTile.state = Tile.STATE_INACTIVE
                        liveTile.label = "NFC 卡包"
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                            liveTile.subtitle = sub
                        }
                        liveTile.updateTile()
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "Async tile subtitle lookup failed", e)
            }
            return
        }
        tile.updateTile()
    }

    companion object {
        private const val TAG = "NfcQuickTileService"
        const val ACTION_TILE_START_HCE = "com.nfcvault.app.ACTION_TILE_START_HCE"

        internal fun resolveTargetCard(store: VaultStore): Triple<String, String, String>? {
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

        internal fun activateCardForTile(
            context: Context,
            store: VaultStore,
            target: Triple<String, String, String>,
        ) {
            val appCtx = context.applicationContext
            val (cardId, cardName, ndefBase64) = target
            store.setActiveHceCard(cardId, ndefBase64, cardName)
            // Transient tile keep-alive: keep HCE active without overwriting user's global background preference.
            store.setTileKeepAliveActive(true)
            HceKeepAliveService.sync(appCtx, store)
            HceKeepAliveService.notifyExternalHceStateChanged(appCtx)
        }

        internal fun requestTileRefresh(context: Context) {
            try {
                requestListeningState(
                    context.applicationContext,
                    ComponentName(context.applicationContext, NfcQuickTileService::class.java)
                )
            } catch (e: Exception) {
                Log.w(TAG, "requestListeningState failed", e)
            }
        }
    }
}
