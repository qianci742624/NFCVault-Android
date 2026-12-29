package com.nfcvault.app

import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.ApplicationInfo
import android.util.Log
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewDatabase
import androidx.webkit.WebViewAssetLoader
import java.io.FileInputStream
import java.io.IOException

/**
 * Stateless WebView hardening, AssetLoader & console-logging helper extracted from MainActivity.
 */
internal object WebViewHostHelper {

    fun createAssetLoader(
        context: Context,
        assetHost: String,
        imageStore: CardImageStore,
    ): WebViewAssetLoader = WebViewAssetLoader.Builder()
        .setDomain(assetHost)
        .addPathHandler("/assets/", StrictMimeAssetsHandler(context.applicationContext))
        .addPathHandler("/card-bg/", CardBgPathHandler(imageStore))
        .build()

    @SuppressLint("SetJavaScriptEnabled")
    fun applyHardenedSettings(webView: WebView, appContext: Context, logTag: String) {
        webView.settings.apply {
            textZoom = 100
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            useWideViewPort = true
            loadWithOverviewMode = true
            @Suppress("DEPRECATION")
            saveFormData = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        try {
            @Suppress("DEPRECATION")
            WebViewDatabase.getInstance(appContext).clearFormData()
        } catch (e: Exception) {
            Log.w(logTag, "clearFormData failed", e)
        }
    }

    internal fun sanitizeConsoleSource(sourceId: String?): String =
        sourceId.orEmpty().substringAfterLast('/').substringBefore('?').ifEmpty { "unknown" }

    fun createConsoleLoggingChromeClient(appContext: Context, logTag: String): WebChromeClient {
        val isDebugBuild = (appContext.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        return object : WebChromeClient() {
            override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean {
                val loc = "${sanitizeConsoleSource(consoleMessage.sourceId())}:${consoleMessage.lineNumber()}"
                when (consoleMessage.messageLevel()) {
                    ConsoleMessage.MessageLevel.ERROR -> {
                        if (isDebugBuild) Log.e(logTag, "[WebView] ${consoleMessage.message()} ($loc)")
                        else Log.e(logTag, "[WebView] console error ($loc)")
                    }
                    ConsoleMessage.MessageLevel.WARNING -> {
                        if (isDebugBuild) Log.w(logTag, "[WebView] ${consoleMessage.message()} ($loc)")
                        else Log.w(logTag, "[WebView] console warning ($loc)")
                    }
                    else -> if (isDebugBuild) Log.d(logTag, "[WebView] ${consoleMessage.message()} ($loc)")
                }
                return super.onConsoleMessage(consoleMessage)
            }
        }
    }

    internal class StrictMimeAssetsHandler(private val context: Context) : WebViewAssetLoader.PathHandler {
        override fun handle(path: String): WebResourceResponse? {
            val clean = path.trimStart('/')
            if (clean.contains("..")) return null
            return try {
                val stream = context.assets.open(clean)
                val mime = when {
                    clean.endsWith(".mjs", true) || clean.endsWith(".js", true) -> "text/javascript"
                    clean.endsWith(".html", true) -> "text/html"
                    clean.endsWith(".css", true) -> "text/css"
                    clean.endsWith(".json", true) -> "application/json"
                    else -> "application/octet-stream"
                }
                val encoding = if (mime == "application/octet-stream") null else "UTF-8"
                WebResourceResponse(mime, encoding, stream)
            } catch (_: IOException) {
                null
            }
        }
    }

    internal class CardBgPathHandler(private val imageStore: CardImageStore) : WebViewAssetLoader.PathHandler {
        override fun handle(path: String): WebResourceResponse? {
            val clean = path.trimStart('/')
            val file = imageStore.resolveSafeFile(clean) ?: return null
            return try {
                WebResourceResponse("image/jpeg", null, FileInputStream(file))
            } catch (_: IOException) {
                null
            }
        }
    }
}
