package com.nfcvault.app

import android.util.Log
import android.content.IntentFilter
import android.content.BroadcastReceiver
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Foreground keep-alive service that runs ONLY when the user explicitly enables
 * "允许后台运行" AND an HCE card is actively emulating. Displays a low-noise status
 * bar notification with a one-tap "停止模拟" button.
 */
class HceKeepAliveService : Service() {

    private var screenOffRegistered = false
    private val screenOffReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action != Intent.ACTION_SCREEN_OFF) return
            val store = VaultStore(applicationContext)
            if (!store.isStopHceOnLockEnabled()) return
            if (store.getActiveHceCardId().isNotEmpty()) {
                store.clearActiveHce()
                notifyExternalHceStateChanged(applicationContext)
                onStoppedFromNotification?.invoke()
            }
            stopSelfSafely()
        }
    }

    override fun onCreate() {
        super.onCreate()
        try {
            val filter = IntentFilter(Intent.ACTION_SCREEN_OFF)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(screenOffReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                @Suppress("UnspecifiedRegisterReceiverFlag")
                registerReceiver(screenOffReceiver, filter)
            }
            screenOffRegistered = true
        } catch (e: Exception) {
            Log.w(TAG, "register screenOffReceiver failed", e)
        }
    }

    override fun onDestroy() {
        serviceRunning = false
        if (screenOffRegistered) {
            try {
                unregisterReceiver(screenOffReceiver)
            } catch (e: Exception) {
                Log.w(TAG, "unregister screenOffReceiver failed", e)
            }
            screenOffRegistered = false
        }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action ?: ACTION_SYNC
        if (action == ACTION_STOP) {
            val store = VaultStore(applicationContext)
            store.clearActiveHce()
            notifyExternalHceStateChanged(applicationContext)
            onStoppedFromNotification?.invoke()
            stopSelfSafely()
            return START_NOT_STICKY
        }

        val store = VaultStore(applicationContext)
        if (!store.shouldKeepHceAlive()) {
            stopSelfSafely()
            return START_NOT_STICKY
        }

        val cardName = store.getActiveHceCardName().ifBlank { "NFC 贴纸" }
        val locked = AppLockManager(applicationContext).requiresUnlockForAction(isSafeDeactivation = false)
        ensureChannel(this)
        val notification = buildNotification(this, cardName, locked)

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                ServiceCompat.startForeground(
                    this,
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            serviceRunning = true
        } catch (e: Exception) {
            serviceRunning = false
            Log.w(TAG, "startForeground denied", e)
            // Gracefully fall back without crashing if OS denies FGS start
            stopSelf()
            return START_NOT_STICKY
        }

        return START_STICKY
    }

    private fun stopSelfSafely() {
        serviceRunning = false
        try {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        } catch (e: Exception) {
            Log.w(TAG, "stopForeground failed", e)
        }
        stopSelf()
    }

    private fun ensureChannel(ctx: Context) = ensureNotificationChannel(ctx)

    private fun buildNotification(ctx: Context, cardName: String, locked: Boolean): Notification =
        buildNotificationStatic(ctx, cardName, locked)

    companion object {
        private const val TAG = "HceKeepAliveService"
        private const val CHANNEL_ID = "nfcvault_hce_bg"
        private const val NOTIFICATION_ID = 4301
        private const val ACTION_SYNC = "com.nfcvault.app.action.SYNC_BG_HCE"
        private const val ACTION_STOP = "com.nfcvault.app.action.STOP_BG_HCE"

        @Volatile
        private var serviceRunning: Boolean = false

        @Volatile
        var onStoppedFromNotification: (() -> Unit)? = null

        @Volatile
        var onExternalHceStateChanged: (() -> Unit)? = null

        fun notifyExternalHceStateChanged(context: Context) {
            val appCtx = context.applicationContext
            requestTileRefresh(appCtx)
            WalletWidgetProvider.requestUpdate(appCtx)
            onExternalHceStateChanged?.invoke()
        }

        fun sync(context: Context, store: VaultStore) {
            val appCtx = context.applicationContext
            if (store.shouldKeepHceAlive()) {
                val intent = Intent(appCtx, HceKeepAliveService::class.java).apply {
                    action = ACTION_SYNC
                }
                try {
                    ContextCompat.startForegroundService(appCtx, intent)
                } catch (e: Exception) {
                    Log.w(TAG, "startForegroundService failed", e)
                }
            } else {
                stop(appCtx)
            }
        }

        fun requestTileRefresh(context: Context) {
            NfcQuickTileService.requestTileRefresh(context)
        }

        internal fun resolveNotificationContent(locked: Boolean, cardName: String): Pair<String, String> {
            if (locked) {
                return "正在后台模拟 NFC 卡片" to "靠近读卡器即可感应（已锁定）"
            }
            val clean = cardName.ifBlank { "NFC 贴纸" }
            return "正在后台模拟：$clean" to "靠近读卡器即可感应"
        }

        private fun ensureNotificationChannel(ctx: Context) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                if (nm.getNotificationChannel(CHANNEL_ID) == null) {
                    val channel = NotificationChannel(
                        CHANNEL_ID,
                        "NFC 后台模拟",
                        NotificationManager.IMPORTANCE_LOW
                    ).apply {
                        description = "允许后台运行时保持 NFC 贴纸 HCE 模拟状态"
                        setShowBadge(false)
                    }
                    nm.createNotificationChannel(channel)
                }
            }
        }

        private fun buildNotificationStatic(appCtx: Context, cardName: String, locked: Boolean): Notification {
            val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            val (titleText, bodyText) = resolveNotificationContent(locked, cardName)
            val openIntent = Intent(appCtx, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val openPending = PendingIntent.getActivity(appCtx, 101, openIntent, piFlags)
            val stopIntent = Intent(appCtx, WalletWidgetProvider.StopHceReceiver::class.java).apply {
                action = WalletWidgetProvider.ACTION_STOP_HCE
            }
            val stopPending = PendingIntent.getBroadcast(appCtx, 102, stopIntent, piFlags)
            return NotificationCompat.Builder(appCtx, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_nfc)
                .setContentTitle(titleText)
                .setContentText(bodyText)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setOngoing(true)
                .setSilent(true)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(openPending)
                .addAction(0, "停止模拟", stopPending)
                .build()
        }

        fun refreshIfRunning(context: Context) {
            val appCtx = context.applicationContext
            val store = VaultStore(appCtx)
            if (!store.shouldKeepHceAlive()) return
            if (serviceRunning) {
                // Update FGS notification in-place via NotificationManager.notify() so Android 12+
                // background lock-timeout refreshes never fail with ForegroundServiceStartNotAllowedException.
                try {
                    val cardName = store.getActiveHceCardName().ifBlank { "NFC 贴纸" }
                    val locked = AppLockManager(appCtx).requiresUnlockForAction(isSafeDeactivation = false)
                    ensureNotificationChannel(appCtx)
                    val nm = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                    nm.notify(NOTIFICATION_ID, buildNotificationStatic(appCtx, cardName, locked))
                } catch (e: Exception) {
                    Log.w(TAG, "In-place FGS notification refresh failed", e)
                }
            } else {
                sync(appCtx, store)
            }
        }

        fun stop(context: Context) {
            val appCtx = context.applicationContext
            try {
                appCtx.stopService(Intent(appCtx, HceKeepAliveService::class.java))
            } catch (e: Exception) {
                Log.w(TAG, "stopService failed", e)
            }
            requestTileRefresh(appCtx)
        }
    }
}
