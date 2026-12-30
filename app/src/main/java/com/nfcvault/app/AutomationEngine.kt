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
import android.util.Log
import android.widget.Toast
import org.json.JSONArray
import java.security.MessageDigest
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Executes chained local automation actions bound to an NFC card or nfcvault://auto/<cardId> sticker.
 */
object AutomationEngine {

    private const val TAG = "AutomationEngine"
    const val MAX_STEPS = 10
    const val MAX_PARAM_LEN = 512

    val ALLOWED_STEP_TYPES = setOf(
        "delay",
        "volume_media",
        "ringer_mode",
        "copy_text",
        "toast",
        "open_app",
        "open_url",
        "broadcast",
    )

    private val BROADCAST_ACTION_REGEX = Regex("^[a-zA-Z][a-zA-Z0-9._-]{2,127}$")
    internal val PACKAGE_NAME_REGEX = Regex("""^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$""")
    private val mainHandler by lazy { Handler(Looper.getMainLooper()) }

    internal fun normalizeAllowedUrl(rawUrl: String): String? {
        val v = rawUrl.trim()
        if (v.isEmpty() || v.length > MAX_PARAM_LEN) return null
        return try {
            UriSafetyPolicy.normalizeAllowedUri(v, allowInternal = false)
        } catch (_: Exception) {
            null
        }
    }

    fun isAllowedUrl(rawUrl: String): Boolean = normalizeAllowedUrl(rawUrl) != null

    private val BLOCKED_BROADCAST_PREFIXES = listOf(
        "android.",
        "com.android.",
        "com.google.android.",
        "com.nfcvault.",
        "com.nfcvaultx.",
        "com.miui.",
        "com.oplus.",
        "com.coloros.",
        "com.samsung.",
    )

    /**
     * Parses optional explicit target package prefix (`com.pkg.name/com.pkg.ACTION`) or plain action (`com.pkg.ACTION`).
     * Returns `Pair(targetPkgOrNull, action)` or null if invalid / blocked.
     */
    internal fun parseBroadcastTarget(raw: String): Pair<String?, String>? {
        val clean = raw.trim()
        if (clean.isEmpty()) return null
        val slash = clean.indexOf('/')
        val targetPkg: String?
        val action: String
        if (slash >= 0) {
            if (clean.indexOf('/', slash + 1) >= 0) return null
            val pkg = clean.substring(0, slash).trim()
            action = clean.substring(slash + 1).trim()
            if (!PACKAGE_NAME_REGEX.matches(pkg)) return null
            val pkgLower = pkg.lowercase()
            if (pkgLower.startsWith("com.nfcvault.") || pkgLower.startsWith("com.nfcvaultx.")) return null
            targetPkg = pkg
        } else {
            targetPkg = null
            action = clean
        }
        if (!BROADCAST_ACTION_REGEX.matches(action)) return null
        val lower = action.lowercase()
        if (BLOCKED_BROADCAST_PREFIXES.any { lower.startsWith(it) }) return null
        return targetPkg to action
    }

    fun isAllowedBroadcastAction(action: String): Boolean = parseBroadcastTarget(action) != null

    /**
     * Validates autoSteps array on both backup import (VaultArchive) and native execution.
     * Returns null when valid, or a descriptive error message when invalid.
     */
    fun validateStepsArray(steps: JSONArray): String? {
        if (steps.length() > MAX_STEPS) {
            return "自动化步骤超过 $MAX_STEPS 步上限"
        }
        for (i in 0 until steps.length()) {
            val step = steps.optJSONObject(i) ?: return "第 ${i + 1} 个自动化步骤格式无效"
            val type = step.optString("type", "").lowercase().trim()
            if (type !in ALLOWED_STEP_TYPES) {
                return "包含不支持的自动化动作：$type"
            }
            val rawV1 = if (step.has("value1") && !step.isNull("value1")) step.opt("value1") else ""
            val rawV2 = if (step.has("value2") && !step.isNull("value2")) step.opt("value2") else ""
            if (rawV1 !is String || rawV2 !is String) {
                return "第 ${i + 1} 个自动化步骤参数类型无效"
            }
            if (rawV1.length > MAX_PARAM_LEN || rawV2.length > MAX_PARAM_LEN) {
                return "第 ${i + 1} 个自动化步骤参数超过长度上限"
            }
            val v1 = rawV1.trim()
            when (type) {
                "open_url" -> if (v1.isNotEmpty() && !isAllowedUrl(v1)) {
                    return "第 ${i + 1} 步链接协议不在允许范围内"
                }
                "broadcast" -> if (v1.isNotEmpty() && !isAllowedBroadcastAction(v1)) {
                    return "第 ${i + 1} 步广播 Action 不符合安全规范"
                }
                "open_app" -> if (v1.isNotEmpty() && !PACKAGE_NAME_REGEX.matches(v1)) {
                    return "第 ${i + 1} 步目标应用包名格式无效"
                }
                "delay" -> if (v1.isNotEmpty()) {
                    val sec = v1.toDoubleOrNull()
                    if (sec == null || !sec.isFinite() || sec < 0.2 || sec > 10.0) {
                        return "第 ${i + 1} 步延时范围无效（仅支持 0.2–10 秒）"
                    }
                }
                "volume_media" -> if (v1.isNotEmpty()) {
                    val pct = v1.toIntOrNull()
                    if (pct == null || pct !in 0..100) {
                        return "第 ${i + 1} 步媒体音量百分比无效（仅支持 0–100）"
                    }
                }
                "ringer_mode" -> if (v1.isNotEmpty() && v1.lowercase() !in setOf("normal", "vibrate", "silent")) {
                    return "第 ${i + 1} 步响铃模式无效（仅支持 normal / vibrate / silent）"
                }
            }
        }
        return null
    }

    private fun runOnMainThreadSync(timeoutMs: Long = 2500L, action: () -> Boolean): Boolean {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return try {
                action()
            } catch (e: Exception) {
                Log.w(TAG, "Main thread automation step failed", e)
                false
            }
        }
        val ok = AtomicBoolean(false)
        val latch = CountDownLatch(1)
        val posted = mainHandler.post {
            try {
                ok.set(action())
            } catch (e: Exception) {
                Log.w(TAG, "Posted main thread automation step failed", e)
                ok.set(false)
            } finally {
                latch.countDown()
            }
        }
        if (!posted) return false
        return try {
            latch.await(timeoutMs, TimeUnit.MILLISECONDS) && ok.get()
        } catch (e: InterruptedException) {
            Log.w(TAG, "Main thread automation step interrupted", e)
            false
        }
    }

    data class AutomationPreview(
        val cardId: String,
        val title: String,
        val stepCount: Int,
        val summaryLines: List<String>,
        val error: String = "",
        val stepsJson: String = "",
        val stepsSha256: String = "",
    )

    internal fun canonicalizeStepsJson(steps: JSONArray): String {
        val canonical = JSONArray()
        for (i in 0 until steps.length()) {
            val step = steps.optJSONObject(i) ?: continue
            canonical.put(
                JSONObject()
                    .put("type", step.optString("type", "").lowercase().trim())
                    .put("value1", step.optString("value1", "").trim())
                    .put("value2", step.optString("value2", "").trim())
            )
        }
        return canonical.toString()
    }

    internal fun computeStepsDigest(steps: JSONArray): String {
        val canonical = canonicalizeStepsJson(steps)
        val digest = MessageDigest.getInstance("SHA-256").digest(canonical.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it.toInt() and 0xFF) }
    }

    internal fun verifyPreviewSnapshot(cardsJson: String, preview: AutomationPreview): String? {
        if (preview.error.isNotEmpty()) return preview.error
        if (preview.stepsJson.isBlank() || preview.stepsSha256.isBlank()) {
            return "确认快照无效，请重新触发确认"
        }
        val arr = try {
            JSONArray(cardsJson)
        } catch (_: Exception) {
            return "卡库读取异常，已取消执行"
        }
        for (i in 0 until arr.length()) {
            val c = arr.optJSONObject(i) ?: continue
            if (c.optString("id") == preview.cardId) {
                if (c.optString("kind", "") != "auto") {
                    return "卡片类型已变更，已中止执行，请重新确认"
                }
                val liveSteps = c.optJSONArray("autoSteps") ?: return "组合任务步骤已清空，已中止执行"
                val liveDigest = computeStepsDigest(liveSteps)
                if (liveDigest != preview.stepsSha256) {
                    return "组合任务内容在确认期间已变更，已中止执行，请重新确认"
                }
                return null
            }
        }
        return "未找到对应的组合任务卡片"
    }

    fun describeStep(step: JSONObject): String {
        val type = step.optString("type", "").lowercase().trim()
        val v1 = step.optString("value1", "").trim()
        val v2 = step.optString("value2", "").trim()
        return when (type) {
            "delay" -> "延时 ${v1.ifEmpty { "1" }} 秒"
            "volume_media" -> "调整媒体音量至 ${(v1.toIntOrNull() ?: 50).coerceIn(0, 100)}%"
            "ringer_mode" -> {
                val lbl = when (v1.lowercase()) {
                    "silent" -> "静音"
                    "vibrate" -> "震动"
                    else -> "响铃"
                }
                "切换响铃模式：$lbl"
            }
            "copy_text" -> "复制文本：${v1.ifEmpty { "(空)" }}"
            "toast" -> "弹出提示：${v1.ifEmpty { "(空)" }}"
            "open_app" -> "打开应用：${v1.ifEmpty { "(未指定)" }}"
            "open_url" -> "打开链接：${v1.ifEmpty { "(未指定)" }}"
            "broadcast" -> if (v2.isNotEmpty()) "发送广播：$v1（参数：$v2）" else "发送广播：$v1"
            else -> "未知动作：$type"
        }
    }

    fun describeCardForConfirmation(store: VaultStore, cardId: String): AutomationPreview? {
        val arr = try {
            JSONArray(store.getCardsJson())
        } catch (e: Exception) {
            Log.w(TAG, "Failed to read cards for automation confirmation", e)
            return null
        }
        for (i in 0 until arr.length()) {
            val c = arr.optJSONObject(i) ?: continue
            if (c.optString("id") == cardId) {
                if (c.optString("kind", "") != "auto") return null
                val title = c.optString("name", "").trim().ifEmpty { "组合任务" }
                val steps = c.optJSONArray("autoSteps")
                if (steps == null || steps.length() == 0) {
                    return AutomationPreview(cardId, title, 0, emptyList(), "该组合任务未配置任何动作步骤")
                }
                val schemaErr = validateStepsArray(steps)
                if (schemaErr != null) {
                    return AutomationPreview(cardId, title, steps.length(), emptyList(), schemaErr)
                }
                val lines = mutableListOf<String>()
                for (k in 0 until steps.length()) {
                    val stepObj = steps.optJSONObject(k) ?: continue
                    lines.add("${k + 1}. ${describeStep(stepObj)}")
                }
                val canonicalSteps = canonicalizeStepsJson(steps)
                val digest = computeStepsDigest(steps)
                return AutomationPreview(
                    cardId = cardId,
                    title = title,
                    stepCount = steps.length(),
                    summaryLines = lines,
                    error = "",
                    stepsJson = canonicalSteps,
                    stepsSha256 = digest,
                )
            }
        }
        return null
    }

    /**
     * TOCTOU-safe execution for confirmed external deep-link/shortcut requests:
     * re-verifies that the live card's steps digest still matches the confirmed preview snapshot,
     * then executes the exact immutable preview stepsJson.
     */
    fun executeVerifiedPreview(
        context: Context,
        store: VaultStore,
        preview: AutomationPreview,
        executor: ExecutorService,
        onComplete: ((JSONObject) -> Unit)? = null,
    ): Pair<Boolean, String> {
        val verifyErr = verifyPreviewSnapshot(store.getCardsJson(), preview)
        if (verifyErr != null) {
            return false to verifyErr
        }
        val queued = executeStepsAsync(context, preview.stepsJson, preview.title, executor, onComplete = onComplete)
        return if (queued) true to "" else false to "自动化任务队列繁忙，请稍后再试"
    }

    fun executeByCardId(
        context: Context,
        store: VaultStore,
        cardId: String,
        executor: ExecutorService,
        suppressSettingsLaunch: Boolean = false,
        onComplete: ((JSONObject) -> Unit)? = null
    ): Boolean {
        val arr = try { JSONArray(store.getCardsJson()) } catch (e: Exception) {
            Log.w(TAG, "Failed to read cards for automation", e)
            null
        } ?: return false
        for (i in 0 until arr.length()) {
            val c = arr.optJSONObject(i) ?: continue
            if (c.optString("id") == cardId) {
                if (c.optString("kind", "") != "auto") return false
                val steps = c.optJSONArray("autoSteps") ?: return false
                val title = c.optString("name", "组合任务")
                return executeStepsAsync(
                    context,
                    steps.toString(),
                    title,
                    executor,
                    suppressSettingsLaunch = suppressSettingsLaunch,
                    onComplete = onComplete,
                )
            }
        }
        return false
    }

    private data class StepRunState(
        var executed: Int = 0,
        var failed: Int = 0,
        val notes: MutableList<String> = mutableListOf(),
        var needsDndPerm: Boolean = false,
        var totalDelayBudgetMs: Long = 20_000L,
    )

    private fun executeDelayStep(v1: String, state: StepRunState): Boolean {
        val requestedMs = ((v1.toDoubleOrNull() ?: 1.0) * 1000.0).toLong().coerceIn(200L, 10000L)
        if (state.totalDelayBudgetMs <= 0L) {
            state.notes.add("总延时已达 20s 上限，跳过后续延时")
            state.failed += 1
            return true
        }
        val ms = minOf(requestedMs, state.totalDelayBudgetMs)
        state.totalDelayBudgetMs -= ms
        return try {
            Thread.sleep(ms)
            state.executed += 1
            true
        } catch (e: InterruptedException) {
            Log.w(TAG, "Automation delay interrupted", e)
            state.failed += 1
            false
        }
    }

    private fun executeVolumeMediaStep(appCtx: Context, v1: String, state: StepRunState) {
        try {
            val pct = (v1.toIntOrNull() ?: 50).coerceIn(0, 100)
            val am = appCtx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            val maxVol = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
            val target = (maxVol * pct / 100.0).toInt().coerceIn(0, maxVol)
            am.setStreamVolume(AudioManager.STREAM_MUSIC, target, 0)
            state.notes.add("媒体音量 ${pct}%")
            state.executed += 1
        } catch (e: Exception) {
            Log.w(TAG, "volume_media failed", e)
            state.notes.add("音量调整受限")
            state.failed += 1
        }
    }

    private fun executeRingerModeStep(
        appCtx: Context,
        v1: String,
        state: StepRunState,
        suppressSettingsLaunch: Boolean = false,
    ) {
        try {
            val am = appCtx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            val nm = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val mode = when (v1.lowercase()) {
                "silent" -> AudioManager.RINGER_MODE_SILENT
                "vibrate" -> AudioManager.RINGER_MODE_VIBRATE
                else -> AudioManager.RINGER_MODE_NORMAL
            }
            if (mode == AudioManager.RINGER_MODE_SILENT && !nm.isNotificationPolicyAccessGranted) {
                state.needsDndPerm = true
                state.failed += 1
                state.notes.add("静音需授予勿扰权限")
                if (!suppressSettingsLaunch) {
                    runOnMainThreadSync {
                        val iPerm = Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS).apply {
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        }
                        appCtx.startActivity(iPerm)
                        true
                    }
                }
            } else {
                am.ringerMode = mode
                val lbl = when (mode) {
                    AudioManager.RINGER_MODE_SILENT -> "静音"
                    AudioManager.RINGER_MODE_VIBRATE -> "震动"
                    else -> "响铃"
                }
                state.notes.add("已切至$lbl")
                state.executed += 1
            }
        } catch (e: Exception) {
            Log.w(TAG, "ringer_mode failed", e)
            state.notes.add("铃声切换受限")
            state.failed += 1
        }
    }

    private fun executeCopyTextStep(appCtx: Context, v1: String, state: StepRunState) {
        if (v1.isEmpty()) return
        val ok = runOnMainThreadSync {
            val cm = appCtx.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                ?: return@runOnMainThreadSync false
            cm.setPrimaryClip(ClipData.newPlainText("NFCVault", v1))
            true
        }
        if (ok) {
            state.notes.add("已复制文本")
            state.executed += 1
        } else {
            state.notes.add("复制文本失败")
            state.failed += 1
        }
    }

    private fun executeToastStep(appCtx: Context, v1: String, state: StepRunState) {
        if (v1.isEmpty()) return
        val ok = runOnMainThreadSync {
            Toast.makeText(appCtx, v1, Toast.LENGTH_SHORT).show()
            true
        }
        if (ok) state.executed += 1 else state.failed += 1
    }

    private fun executeOpenAppStep(appCtx: Context, v1: String, state: StepRunState) {
        if (v1.isEmpty()) return
        val launch = appCtx.packageManager.getLaunchIntentForPackage(v1)
        if (launch == null) {
            state.notes.add("未安装 $v1")
            state.failed += 1
            return
        }
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val ok = runOnMainThreadSync {
            appCtx.startActivity(launch)
            true
        }
        if (ok) {
            state.notes.add("启动 $v1")
            state.executed += 1
        } else {
            state.notes.add("启动 $v1 失败")
            state.failed += 1
        }
    }

    private fun executeOpenUrlStep(appCtx: Context, v1: String, state: StepRunState) {
        if (v1.isEmpty()) return
        val fixed = normalizeAllowedUrl(v1)
        if (fixed == null) {
            state.notes.add("已拦截不允许的链接")
            state.failed += 1
            return
        }
        val ok = runOnMainThreadSync {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(fixed)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            appCtx.startActivity(intent)
            true
        }
        if (ok) {
            state.notes.add("打开链接")
            state.executed += 1
        } else {
            state.notes.add("无法打开链接")
            state.failed += 1
        }
    }

    private fun executeBroadcastStep(appCtx: Context, v1: String, v2: String, state: StepRunState) {
        if (v1.isEmpty()) return
        val parsed = parseBroadcastTarget(v1)
        if (parsed == null) {
            state.notes.add("广播被安全策略拦截")
            state.failed += 1
            return
        }
        val (targetPkg, action) = parsed
        try {
            val intent = Intent(action).apply {
                if (!targetPkg.isNullOrEmpty()) setPackage(targetPkg)
                if (v2.isNotEmpty()) putExtra("nfcvault_payload", v2)
            }
            appCtx.sendBroadcast(intent)
            state.notes.add("已发广播")
            state.executed += 1
        } catch (e: Exception) {
            Log.w(TAG, "broadcast failed (err=${e.javaClass.simpleName})")
            state.notes.add("广播受限")
            state.failed += 1
        }
    }

    fun executeStepsAsync(
        context: Context,
        stepsJson: String,
        title: String,
        executor: ExecutorService,
        suppressSettingsLaunch: Boolean = false,
        onComplete: ((JSONObject) -> Unit)? = null,
    ): Boolean {
        val appCtx = context.applicationContext
        val task = Runnable {
            val steps = try { JSONArray(stepsJson) } catch (e: Exception) {
                Log.w(TAG, "Invalid autoSteps JSON", e)
                JSONArray()
            }
            if (steps.length() == 0) {
                val fail = JSONObject().put("ok", false).put("message", "该组合任务未配置任何动作步骤")
                mainHandler.post { onComplete?.invoke(fail) }
                return@Runnable
            }
            val schemaErr = validateStepsArray(steps)
            if (schemaErr != null) {
                Log.w(TAG, "Rejected automation steps: $schemaErr")
                val fail = JSONObject().put("ok", false).put("message", "已拦截不安全的组合任务：$schemaErr")
                mainHandler.post { onComplete?.invoke(fail) }
                return@Runnable
            }

            val state = StepRunState()
            for (i in 0 until steps.length()) {
                val step = steps.optJSONObject(i) ?: continue
                val type = step.optString("type", "").lowercase().trim()
                val v1 = step.optString("value1", "").trim()
                val v2 = step.optString("value2", "").trim()

                val shouldContinue = when (type) {
                    "delay" -> executeDelayStep(v1, state)
                    "volume_media" -> { executeVolumeMediaStep(appCtx, v1, state); true }
                    "ringer_mode" -> { executeRingerModeStep(appCtx, v1, state, suppressSettingsLaunch); true }
                    "copy_text" -> { executeCopyTextStep(appCtx, v1, state); true }
                    "toast" -> { executeToastStep(appCtx, v1, state); true }
                    "open_app" -> { executeOpenAppStep(appCtx, v1, state); true }
                    "open_url" -> { executeOpenUrlStep(appCtx, v1, state); true }
                    "broadcast" -> { executeBroadcastStep(appCtx, v1, v2, state); true }
                    else -> true
                }
                if (!shouldContinue) break
            }

            val summary = if (state.notes.isNotEmpty()) state.notes.joinToString(" · ") else "已执行 ${state.executed} 步"
            val result = JSONObject().apply {
                put("ok", state.executed > 0 && state.failed == 0 && !state.needsDndPerm)
                put("executed", state.executed)
                put("failed", state.failed)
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
        return try {
            if (executor.isShutdown) return false
            executor.execute(task)
            true
        } catch (e: RejectedExecutionException) {
            Log.w(TAG, "Automation executor rejected task", e)
            false
        }
    }
}
