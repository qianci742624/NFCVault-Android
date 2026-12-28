package com.nfcvault.app

import android.content.Intent

/**
 * Stateless external Intent parser for MainActivity: separates URI/action parsing from Activity & AppLock state.
 */
internal object IntentRouteHelper {

    sealed class ExternalRoute {
        data class AutoDeepLink(val cardId: String) : ExternalRoute()
        data class LegacyCardShortcut(val cardId: String, val mode: String) : ExternalRoute()
        data object None : ExternalRoute()
    }

    fun parseExternalRoute(intent: Intent?, cardShortcutAction: String): ExternalRoute {
        if (intent == null) return ExternalRoute.None
        val dataUri = intent.data
        if (intent.action == Intent.ACTION_VIEW &&
            dataUri != null &&
            dataUri.scheme.equals("nfcvault", ignoreCase = true) &&
            dataUri.host.equals("auto", ignoreCase = true)
        ) {
            val autoCardId = dataUri.lastPathSegment?.trim().orEmpty()
            if (autoCardId.isNotEmpty()) {
                return ExternalRoute.AutoDeepLink(autoCardId)
            }
            return ExternalRoute.None
        }
        if (intent.action == cardShortcutAction) {
            val cardId = intent.getStringExtra(ShortcutTriggerActivity.EXTRA_CARD_ID)?.trim().orEmpty()
            val mode = intent.getStringExtra(ShortcutTriggerActivity.EXTRA_MODE)?.trim().orEmpty().ifEmpty { "trigger" }
            if (cardId.isNotEmpty()) {
                return ExternalRoute.LegacyCardShortcut(cardId, mode)
            }
        }
        return ExternalRoute.None
    }
}
