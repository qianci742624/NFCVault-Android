package com.nfcvault.app

import android.util.Log
import android.content.IntentFilter
import android.content.BroadcastReceiver
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.service.quicksettings.TileService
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
        if (!store.isBackgroundEmulationEnabled() || store.getActiveHceCardId().isEmpty()) {
            stopSelfSafely()
            return START_NOT_STICKY
        }

        val cardName = store.getActiveHceCardName().ifBlank { "NFC 贴纸" }
        val locked = AppLockManager(applicationContext).requiresUnlockForAction(isSafeDeactivation = false)
        ensureChannel()
        val notification = buildNotification(cardName, locked)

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
        } catch (e: Exception) {
            Log.w(TAG, "startForeground denied", e)
            // Gracefully fall back without crashing if OS denies FGS start
            stopSelf()
            return START_NOT_STICKY
        }

        return START_STICKY
    }

    private fun stopSelfSafely() {
        try {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        } catch (e: Exception) {
            Log.w(TAG, "stopForeground failed", e)
        }
        stopSelf()
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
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

    private fun buildNotification(cardName: String, locked: Boolean): Notification {
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val (titleText, bodyText) = resolveNotificationContent(locked, cardName)

        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPending = PendingIntent.getActivity(this, 101, openIntent, piFlags)

        val stopIntent = Intent(this, HceKeepAliveService::class.java).apply {
            action = ACTION_STOP
        }
        val stopPending = PendingIntent.getService(this, 102, stopIntent, piFlags)

        return NotificationCompat.Builder(this, CHANNEL_ID)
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

    companion object {
        private const val TAG = "HceKeepAliveService"
        private const val CHANNEL_ID = "nfcvault_hce_bg"
        private const val NOTIFICATION_ID = 4301
        private const val ACTION_SYNC = "com.nfcvault.app.action.SYNC_BG_HCE"
        private const val ACTION_STOP = "com.nfcvault.app.action.STOP_BG_HCE"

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
            if (store.isBackgroundEmulationEnabled() && store.getActiveHceCardId().isNotEmpty()) {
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
            try {
                val appCtx = context.applicationContext
                TileService.requestListeningState(
                    appCtx,
                    ComponentName(appCtx, NfcQuickTileService::class.java)
                )
            } catch (e: Exception) {
                Log.w(TAG, "requestTileRefresh failed", e)
            }
        }

        internal fun resolveNotificationContent(locked: Boolean, cardName: String): Pair<String, String> {
            if (locked) {
                return "正在后台模拟 NFC 卡片" to "靠近读卡器即可感应（已锁定）"
            }
            val clean = cardName.ifBlank { "NFC 贴纸" }
            return "正在后台模拟：$clean" to "靠近读卡器即可感应"
        }

        fun refreshIfRunning(context: Context) {
            val appCtx = context.applicationContext
            val store = VaultStore(appCtx)
            if (store.isBackgroundEmulationEnabled() && store.getActiveHceCardId().isNotEmpty()) {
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
