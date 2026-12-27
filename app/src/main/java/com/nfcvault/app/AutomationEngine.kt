package com.nfcvault.app

import android.app.NotificationManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.widget.Toast
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ExecutorService

/**
 * Executes chained local automation actions bound to an NFC card or nfcvault://auto/<cardId> sticker.
 */
object AutomationEngine {

    private val mainHandler = Handler(Looper.getMainLooper())

    fun executeByCardId(
        context: Context,
        store: VaultStore,
        cardId: String,
        executor: ExecutorService,
        onComplete: ((JSONObject) -> Unit)? = null
    ): Boolean {
        val arr = try { JSONArray(store.getCardsJson()) } catch (_: Exception) { null } ?: return false
        for (i in 0 until arr.length()) {
            val c = arr.optJSONObject(i) ?: continue
            if (c.optString("id") == cardId) {
                val steps = c.optJSONArray("autoSteps") ?: return false
                val title = c.optString("name", "组合任务")
                executeStepsAsync(context, steps.toString(), title, executor, onComplete)
                return true
            }
        }
        return false
    }

    fun executeStepsAsync(
        context: Context,
        stepsJson: String,
        title: String,
        executor: ExecutorService,
        onComplete: ((JSONObject) -> Unit)? = null
    ) {
        val appCtx = context.applicationContext
        executor.execute {
            val steps = try { JSONArray(stepsJson) } catch (_: Exception) { JSONArray() }
            if (steps.length() == 0) {
                val fail = JSONObject().put("ok", false).put("message", "该组合任务未配置任何动作步骤")
                mainHandler.post { onComplete?.invoke(fail) }
                return@execute
            }
            var executed = 0
            val notes = mutableListOf<String>()
            var needsDndPerm = false

            for (i in 0 until steps.length()) {
                val step = steps.optJSONObject(i) ?: continue
                val type = step.optString("type", "").lowercase().trim()
                val v1 = step.optString("value1", "").trim()
                val v2 = step.optString("value2", "").trim()

                when (type) {
                    "delay" -> {
                        val ms = ((v1.toDoubleOrNull() ?: 1.0) * 1000.0).toLong().coerceIn(200L, 10000L)
                        try { Thread.sleep(ms) } catch (_: InterruptedException) { break }
                        executed += 1
                    }
                    "volume_media" -> {
                        try {
                            val pct = (v1.toIntOrNull() ?: 50).coerceIn(0, 100)
                            val am = appCtx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
                            val maxVol = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
                            val target = (maxVol * pct / 100.0).toInt().coerceIn(0, maxVol)
                            am.setStreamVolume(AudioManager.STREAM_MUSIC, target, 0)
                            notes.add("媒体音量 ${pct}%")
                            executed += 1
                        } catch (_: Exception) {
                            notes.add("音量调整受限")
                        }
                    }
                    "ringer_mode" -> {
                        try {
                            val am = appCtx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
                            val nm = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                            val mode = when (v1.lowercase()) {
                                "silent" -> AudioManager.RINGER_MODE_SILENT
                                "vibrate" -> AudioManager.RINGER_MODE_VIBRATE
                                else -> AudioManager.RINGER_MODE_NORMAL
                            }
                            if (mode == AudioManager.RINGER_MODE_SILENT && !nm.isNotificationPolicyAccessGranted) {
                                needsDndPerm = true
                                notes.add("静音需授予勿扰权限")
                                mainHandler.post {
                                    try {
                                        val iPerm = Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS).apply {
                                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                        }
                                        appCtx.startActivity(iPerm)
                                    } catch (_: Exception) {}
                                }
                            } else {
                                am.ringerMode = mode
                                val lbl = when (mode) {
                                    AudioManager.RINGER_MODE_SILENT -> "静音"
                                    AudioManager.RINGER_MODE_VIBRATE -> "震动"
                                    else -> "响铃"
                                }
                                notes.add("已切至$lbl")
                                executed += 1
                            }
                        } catch (_: Exception) {
                            notes.add("铃声切换受限")
                        }
                    }
                    "copy_text" -> {
                        if (v1.isNotEmpty()) {
                            mainHandler.post {
                                try {
                                    val cm = appCtx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                                    cm.setPrimaryClip(ClipData.newPlainText("NFCVault", v1))
                                } catch (_: Exception) {}
                            }
                            notes.add("已复制文本")
                            executed += 1
                        }
                    }
                    "toast" -> {
                        if (v1.isNotEmpty()) {
                            mainHandler.post {
                                Toast.makeText(appCtx, v1, Toast.LENGTH_SHORT).show()
                            }
                            executed += 1
                        }
                    }
                    "open_app" -> {
                        if (v1.isNotEmpty()) {
                            val launch = appCtx.packageManager.getLaunchIntentForPackage(v1)
                            if (launch != null) {
                                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                mainHandler.post {
                                    try { appCtx.startActivity(launch) } catch (_: Exception) {}
                                }
                                notes.add("启动 $v1")
                                executed += 1
                            } else {
                                notes.add("未安装 $v1")
                            }
                        }
                    }
                    "open_url" -> {
                        if (v1.isNotEmpty()) {
                            val fixed = if (v1.contains("://") || v1.startsWith("tel:") || v1.startsWith("sms:")) v1 else "https://$v1"
                            mainHandler.post {
                                try {
                                    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(fixed)).apply {
                                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                    }
                                    appCtx.startActivity(intent)
                                } catch (_: Exception) {}
                            }
                            notes.add("打开链接")
                            executed += 1
                        }
                    }
                    "broadcast" -> {
                        if (v1.isNotEmpty()) {
                            try {
                                val intent = Intent(v1).apply {
                                    if (v2.isNotEmpty()) putExtra("nfcvault_payload", v2)
                                }
                                appCtx.sendBroadcast(intent)
                                notes.add("已发广播")
                                executed += 1
                            } catch (_: Exception) {
                                notes.add("广播受限")
                            }
                        }
                    }
                }
            }

            val summary = if (notes.isNotEmpty()) notes.joinToString(" · ") else "已执行 $executed 步"
            val result = JSONObject().apply {
                put("ok", executed > 0 && !needsDndPerm)
                put("executed", executed)
                put("total", steps.length())
                put("message", "「$title」$summary")
            }
            mainHandler.post {
                if (onComplete != null) {
                    onComplete(result)
                } else {
                    Toast.makeText(appCtx, result.optString("message"), Toast.LENGTH_SHORT).show()
                }
            }
        }
    }
}
