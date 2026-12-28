package com.nfcvault.app

import android.util.Log
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.view.View
import android.widget.RemoteViews
import org.json.JSONArray
import org.json.JSONObject

class WalletWidgetProvider : AppWidgetProvider() {

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        if (appWidgetIds.isEmpty()) return
        val store = VaultStore(context.applicationContext)
        val activeHceId = store.getActiveHceCardId()
        val activeHceName = store.getActiveHceCardName()
        val topCards = pickTopCards(store)
        for (widgetId in appWidgetIds) {
            updateSingleWidget(context, appWidgetManager, widgetId, activeHceId, activeHceName, topCards)
        }
    }

    class StopHceReceiver : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action != ACTION_STOP_HCE) return
            val appCtx = context.applicationContext
            val store = VaultStore(appCtx)
            store.clearActiveHce()
            HceKeepAliveService.stop(appCtx)
            HceKeepAliveService.notifyExternalHceStateChanged(appCtx)
            requestUpdate(appCtx)
        }
    }

    private fun updateSingleWidget(
        context: Context,
        mgr: AppWidgetManager,
        widgetId: Int,
        activeHceId: String,
        activeHceName: String,
        topCards: List<JSONObject>
    ) {
        val views = RemoteViews(context.packageName, R.layout.widget_wallet)

        val openAppPi = PendingIntent.getActivity(
            context,
            900,
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        views.setOnClickPendingIntent(R.id.widget_title, openAppPi)
        views.setOnClickPendingIntent(R.id.widget_empty, openAppPi)

        if (activeHceId.isNotEmpty()) {
            views.setTextViewText(R.id.widget_status, "模拟中 · ${activeHceName.ifBlank { "NFC 贴纸" }}")
            views.setViewVisibility(R.id.widget_stop_btn, View.VISIBLE)
            val stopPi = PendingIntent.getBroadcast(
                context,
                901,
                Intent(context, StopHceReceiver::class.java).setAction(ACTION_STOP_HCE),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            views.setOnClickPendingIntent(R.id.widget_stop_btn, stopPi)
        } else {
            views.setTextViewText(R.id.widget_status, "轻点卡片快捷模拟/触发")
            views.setViewVisibility(R.id.widget_stop_btn, View.GONE)
        }

        val slotIds = intArrayOf(R.id.widget_slot_0, R.id.widget_slot_1, R.id.widget_slot_2, R.id.widget_slot_3)
        val nameIds = intArrayOf(R.id.widget_slot_0_name, R.id.widget_slot_1_name, R.id.widget_slot_2_name, R.id.widget_slot_3_name)
        val subIds = intArrayOf(R.id.widget_slot_0_sub, R.id.widget_slot_1_sub, R.id.widget_slot_2_sub, R.id.widget_slot_3_sub)

        if (topCards.isEmpty()) {
            views.setViewVisibility(R.id.widget_row_1, View.GONE)
            views.setViewVisibility(R.id.widget_row_2, View.GONE)
            views.setViewVisibility(R.id.widget_empty, View.VISIBLE)
        } else {
            views.setViewVisibility(R.id.widget_empty, View.GONE)
            views.setViewVisibility(R.id.widget_row_1, View.VISIBLE)
            views.setViewVisibility(R.id.widget_row_2, if (topCards.size > 2) View.VISIBLE else View.GONE)

            for (i in 0 until 4) {
                if (i < topCards.size) {
                    val c = topCards[i]
                    val id = c.optString("id", "")
                    val name = c.optString("name", "NFC 卡片")
                    val kind = c.optString("kind", "")
                    val isActive = id.isNotEmpty() && id == activeHceId
                    val sub = when {
                        isActive -> "正在模拟 · 点此停止"
                        kind == "auto" -> "组合自动化任务"
                        c.optString("group", "").isNotEmpty() -> "#${c.optString("group")}"
                        else -> "轻点切换模拟"
                    }
                    views.setViewVisibility(slotIds[i], View.VISIBLE)
                    views.setTextViewText(nameIds[i], name)
                    views.setTextViewText(subIds[i], sub)
                    views.setInt(
                        slotIds[i],
                        "setBackgroundResource",
                        if (isActive) R.drawable.widget_item_active_bg else R.drawable.widget_item_bg
                    )
                    val tapIntent = Intent(context, WidgetTriggerActivity::class.java).apply {
                        putExtra(WidgetTriggerActivity.EXTRA_CARD_ID, id)
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION
                    }
                    val pi = PendingIntent.getActivity(
                        context,
                        1000 + i,
                        tapIntent,
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                    )
                    views.setOnClickPendingIntent(slotIds[i], pi)
                } else {
                    views.setViewVisibility(slotIds[i], View.GONE)
                }
            }
        }

        mgr.updateAppWidget(widgetId, views)
    }

    private fun pickTopCards(store: VaultStore): List<JSONObject> {
        val arr = try { JSONArray(store.getCardsJson()) } catch (_: Exception) { return emptyList() }
        val candidates = mutableListOf<JSONObject>()
        for (i in 0 until arr.length()) {
            val obj = arr.optJSONObject(i) ?: continue
            val hasNdef = obj.optString("ndefBase64", "").isNotEmpty()
            val isAuto = obj.optString("kind", "") == "auto"
            if (hasNdef || isAuto) candidates.add(obj)
        }
        return candidates
            .sortedWith(
                compareByDescending<JSONObject> { if (it.optBoolean("pinned", false)) 1 else 0 }
                    .thenByDescending { it.optInt("useCount", 0) }
                    .thenByDescending { it.optLong("lastUsedAt", 0L) }
            )
            .take(4)
    }

    companion object {
        const val ACTION_STOP_HCE = "com.nfcvault.app.WIDGET_STOP_HCE"

        fun requestUpdate(context: Context) {
            try {
                val appCtx = context.applicationContext
                val mgr = AppWidgetManager.getInstance(appCtx)
                val ids = mgr.getAppWidgetIds(ComponentName(appCtx, WalletWidgetProvider::class.java))
                if (ids.isNotEmpty()) {
                    val intent = Intent(appCtx, WalletWidgetProvider::class.java).apply {
                        action = AppWidgetManager.ACTION_APPWIDGET_UPDATE
                        putExtra(AppWidgetManager.EXTRA_APPWIDGET_IDS, ids)
                    }
                    appCtx.sendBroadcast(intent)
                }
            } catch (e: Exception) {
                Log.w("WalletWidgetProvider", "requestUpdate failed", e)
            }
        }
    }
}
