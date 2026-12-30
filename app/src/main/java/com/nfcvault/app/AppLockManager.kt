package com.nfcvault.app

import android.content.Context
import android.os.SystemClock
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity

/**
 * 应用锁管理：切到后台超过 60 秒返回前台（或冷启动）时触发系统生物识别/锁屏密码验证。
 * 安全策略（Fail-Closed）：任何验证失败、取消或系统身份验证不可用时均禁止放行。
 */
class AppLockManager(context: Context) {

    enum class AuthState {
        AVAILABLE,
        NO_CREDENTIAL,
        UNAVAILABLE
    }

    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun isEnabled(): Boolean = prefs.getBoolean(KEY_ENABLED, false)

    fun checkAuthAvailability(context: Context): AuthState {
        val status = BiometricManager.from(context).canAuthenticate(AUTHENTICATORS)
        return when (status) {
            BiometricManager.BIOMETRIC_SUCCESS -> AuthState.AVAILABLE
            BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED -> AuthState.NO_CREDENTIAL
            else -> AuthState.UNAVAILABLE
        }
    }

    /**
     * 启用应用锁前校验系统是否已配置生物识别或锁屏密码，避免无凭据设备误开启后锁死。
     */
    fun setEnabled(context: Context, enabled: Boolean): Boolean {
        if (enabled && checkAuthAvailability(context) != AuthState.AVAILABLE) {
            return false
        }
        prefs.edit().putBoolean(KEY_ENABLED, enabled).apply()
        synchronized(sessionLock) {
            // 刚开启时视为当前会话已解锁，切后台超 60 秒或下次冷启动后生效
            backgroundSinceMs = 0L
            unlockedOnce = true
        }
        return true
    }

    fun onAppBackgrounded() {
        if (!isEnabled()) return
        synchronized(sessionLock) {
            val now = SystemClock.elapsedRealtime()
            val (nextUnlocked, nextBg) = transitionOnBackground(unlockedOnce, backgroundSinceMs, now)
            unlockedOnce = nextUnlocked
            backgroundSinceMs = nextBg
        }
    }

    /**
     * Immediately re-locks the session (used by single-shot widget/shortcut/tile trampolines
     * so the home screen widget never remains unmasked after a trampoline action completes).
     */
    fun relockNow() {
        if (!isEnabled()) return
        synchronized(sessionLock) {
            unlockedOnce = false
            backgroundSinceMs = 0L
        }
    }

    fun onHostDestroyed(activity: FragmentActivity) {
        synchronized(sessionLock) {
            if (promptShowing && activePromptHostId == System.identityHashCode(activity)) {
                promptShowing = false
                activePromptHostId = 0
            }
        }
    }

    fun needsUnlockOnResume(): Boolean {
        if (!isEnabled()) return false
        synchronized(sessionLock) {
            val needs = evaluateNeedsUnlock(
                enabled = true,
                unlockedOnce = unlockedOnce,
                backgroundSinceMs = backgroundSinceMs,
                nowMs = SystemClock.elapsedRealtime(),
                isSafeDeactivation = false,
            )
            if (needs) {
                unlockedOnce = false
                backgroundSinceMs = 0L
            }
            return needs
        }
    }

    /**
     * Checks whether a system entry point (widget / shortcut / quick tile) requires
     * authentication right now. Safe deactivation (stopping active HCE) never requires unlock.
     */
    fun requiresUnlockForAction(isSafeDeactivation: Boolean = false): Boolean {
        if (isSafeDeactivation || !isEnabled()) return false
        return needsUnlockOnResume()
    }

    fun authenticateIfNeeded(
        activity: FragmentActivity,
        onUnlocked: () -> Unit = {},
        onDenied: (reason: String, canRetry: Boolean) -> Unit = { _, _ -> activity.moveTaskToBack(true) },
        ephemeralUnlock: Boolean = false,
    ) {
        if (!needsUnlockOnResume()) {
            onUnlocked()
            return
        }
        val authState = checkAuthAvailability(activity)
        if (authState != AuthState.AVAILABLE) {
            // Fail-Closed：系统认证不可用时严禁放行
            synchronized(sessionLock) { unlockedOnce = false }
            val msg = if (authState == AuthState.NO_CREDENTIAL) {
                "系统未设置锁屏密码或生物识别，已禁止访问卡包，请先在系统设置中开启锁屏密码"
            } else {
                "系统身份验证当前不可用，已禁止访问卡包"
            }
            onDenied(msg, true)
            return
        }

        val acquired = synchronized(sessionLock) {
            if (promptShowing) {
                false
            } else {
                promptShowing = true
                activePromptHostId = System.identityHashCode(activity)
                true
            }
        }
        if (!acquired) {
            onDenied("身份验证正在进行中，请先完成当前验证", false)
            return
        }
        val executor = ContextCompat.getMainExecutor(activity)
        val prompt = BiometricPrompt(
            activity,
            executor,
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    synchronized(sessionLock) {
                        promptShowing = false
                        activePromptHostId = 0
                        val (nextUnlocked, nextBg) = nextUnlockedStateOnAuthSuccess(
                            currentUnlockedOnce = unlockedOnce,
                            currentBackgroundSinceMs = backgroundSinceMs,
                            ephemeralUnlock = ephemeralUnlock,
                        )
                        unlockedOnce = nextUnlocked
                        backgroundSinceMs = nextBg
                    }
                    onUnlocked()
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    synchronized(sessionLock) {
                        promptShowing = false
                        activePromptHostId = 0
                        unlockedOnce = false
                    }
                    val msg = errString.toString().ifBlank { "身份验证未通过，无法访问卡包" }
                    onDenied(msg, true)
                }

                override fun onAuthenticationFailed() {
                    // 单次识别失败由系统弹窗继续提示重试，不改变 unlockedOnce
                }
            },
        )
        val info = BiometricPrompt.PromptInfo.Builder()
            .setTitle("解锁 NFCVault X")
            .setSubtitle("验证身份以继续访问卡片")
            .setAllowedAuthenticators(AUTHENTICATORS)
            .build()
        try {
            prompt.authenticate(info)
        } catch (e: Exception) {
            synchronized(sessionLock) {
                promptShowing = false
                activePromptHostId = 0
                unlockedOnce = false
            }
            onDenied("无法调起身份验证：${e.message ?: "未知错误"}", true)
        }
    }

    companion object {
        private const val PREFS_NAME = "nfcvault_applock"
        private const val KEY_ENABLED = "enabled"
        internal const val LOCK_TIMEOUT_MS = 60_000L
        private const val AUTHENTICATORS =
            BiometricManager.Authenticators.BIOMETRIC_STRONG or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL

        private val sessionLock = Any()
        @Volatile
        private var backgroundSinceMs: Long = 0L
        @Volatile
        private var unlockedOnce: Boolean = false
        @Volatile
        private var promptShowing: Boolean = false
        @Volatile
        private var activePromptHostId: Int = 0

        /**
         * Pure background transition (JVM-testable):
         * - If already locked (`!unlockedOnce`), stay locked and never refresh `backgroundSinceMs`.
         * - If previously unlocked but already timed out (>= LOCK_TIMEOUT_MS), latch `unlockedOnce = false`
         *   so a subsequent onStop() cannot reset the 60s countdown and bypass AppLock.
         */
        internal fun transitionOnBackground(
            unlockedOnce: Boolean,
            backgroundSinceMs: Long,
            nowMs: Long,
        ): Pair<Boolean, Long> {
            if (!unlockedOnce) return false to 0L
            if (backgroundSinceMs > 0L) {
                val elapsed = nowMs - backgroundSinceMs
                if (elapsed < 0L || elapsed >= LOCK_TIMEOUT_MS) {
                    return false to 0L
                }
                return true to backgroundSinceMs
            }
            return true to nowMs
        }

        internal fun nextUnlockedStateOnAuthSuccess(
            currentUnlockedOnce: Boolean,
            currentBackgroundSinceMs: Long,
            ephemeralUnlock: Boolean,
        ): Pair<Boolean, Long> =
            if (ephemeralUnlock) currentUnlockedOnce to currentBackgroundSinceMs else true to 0L

        internal fun evaluateNeedsUnlock(
            enabled: Boolean,
            unlockedOnce: Boolean,
            backgroundSinceMs: Long,
            nowMs: Long,
            isSafeDeactivation: Boolean = false,
        ): Boolean {
            if (!enabled || isSafeDeactivation) return false
            if (!unlockedOnce) return true
            if (backgroundSinceMs == 0L) return false
            val elapsed = nowMs - backgroundSinceMs
            return elapsed < 0L || elapsed >= LOCK_TIMEOUT_MS
        }
    }
}
