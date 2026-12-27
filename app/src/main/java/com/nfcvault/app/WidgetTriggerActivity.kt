package com.nfcvault.app

import android.app.Activity
import android.os.Bundle
import android.widget.Toast
import org.json.JSONArray
import java.util.concurrent.Executors

/**
 * Invisible zero-chrome trampoline Activity for desktop widget card clicks:
 * toggles HCE emulation or executes local automation without forcing the full WebView open.
 */
class WidgetTriggerActivity : Activity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val cardId = intent?.getStringExtra(EXTRA_CARD_ID)?.trim().orEmpty()
        if (cardId.isEmpty()) {
            finish()
            return
        }

        val store = VaultStore(applicationContext)
        val arr = try { JSONArray(store.getCardsJson()) } catch (_: Exception) { null }
        var target: org.json.JSONObject? = null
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
            WalletWidgetProvider.requestUpdate(applicationContext)
            finish()
            return
        }

        val kind = target.optString("kind", "")
        val name = target.optString("name", "NFC 卡片")
        if (kind == "auto") {
            val exec = Executors.newSingleThreadExecutor()
            AutomationEngine.executeByCardId(applicationContext, store, cardId, exec) { res ->
                Toast.makeText(applicationContext, res.optString("message", "已触发「$name」"), Toast.LENGTH_SHORT).show()
                exec.shutdown()
            }
        } else {
            val currentActive = store.getActiveHceCardId()
            val ndef = target.optString("ndefBase64", "")
            if (currentActive == cardId) {
                store.clearActiveHce()
                HceKeepAliveService.stop(applicationContext)
                HceKeepAliveService.notifyExternalHceStateChanged(applicationContext)
                Toast.makeText(applicationContext, "已停止模拟「$name」", Toast.LENGTH_SHORT).show()
            } else if (ndef.isNotEmpty()) {
                store.setActiveHceCard(cardId, ndef, name)
                HceKeepAliveService.sync(applicationContext, store)
                HceKeepAliveService.notifyExternalHceStateChanged(applicationContext)
                Toast.makeText(applicationContext, "已开启模拟「$name」", Toast.LENGTH_SHORT).show()
            } else {
                Toast.makeText(applicationContext, "该卡片无 HCE 数据", Toast.LENGTH_SHORT).show()
            }
        }
        WalletWidgetProvider.requestUpdate(applicationContext)
        finish()
        overridePendingTransition(0, 0)
    }

    companion object {
        const val EXTRA_CARD_ID = "widget_card_id"
    }
}
