package com.nfcvault.app

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.net.wifi.WifiNetworkSuggestion
import android.nfc.NdefMessage
import android.nfc.NdefRecord
import android.nfc.NfcAdapter
import android.os.Build
import android.os.Parcelable
import android.provider.Settings
import android.util.Base64
import org.json.JSONObject
import java.nio.charset.StandardCharsets

/**
 * Simulates a local NFC tap on this device using a saved NDEF sticker payload,
 * without requiring the physical NFC sticker to be present.
 */
object LocalTriggerEngine {

    fun trigger(
        context: Context,
        ndefBase64: String,
        kind: String,
        payloadText: String,
        wifiPass: String,
        uidHex: String
    ): JSONObject {
        val rawBytes = try {
            if (ndefBase64.isNotBlank()) Base64.decode(ndefBase64, Base64.DEFAULT) else null
        } catch (_: Exception) {
            null
        }

        val ndefMessage = try {
            if (rawBytes != null && rawBytes.isNotEmpty()) NdefMessage(rawBytes) else null
        } catch (_: Exception) {
            null
        }

        val uidBytes = NdefCodec.parseHexUid(uidHex)

        // Extract optional Android Application Record (AAR) package name
        val aarPkg = ndefMessage?.records?.firstOrNull { rec ->
            rec.tnf == NdefRecord.TNF_EXTERNAL_TYPE &&
                String(rec.type, StandardCharsets.US_ASCII) == "android.com:pkg"
        }?.let { String(it.payload, StandardCharsets.UTF_8).trim() }?.takeIf { it.isNotEmpty() }

        // 1. Inspect NDEF primary record if available
        val primary = ndefMessage?.records?.firstOrNull()
        if (primary != null && ndefMessage != null) {
            when (primary.tnf) {
                NdefRecord.TNF_WELL_KNOWN -> {
                    if (primary.type.contentEquals(NdefRecord.RTD_URI)) {
                        val uri = primary.toUri()
                        if (uri != null) {
                            return launchUriSticker(context, uri, ndefMessage, uidBytes, aarPkg)
                        }
                    } else if (primary.type.contentEquals(NdefRecord.RTD_TEXT)) {
                        val text = decodeTextRecord(primary).ifEmpty { payloadText }
                        return triggerText(context, text, ndefMessage, uidBytes, aarPkg)
                    }
                }
                NdefRecord.TNF_ABSOLUTE_URI -> {
                    val rawUri = String(primary.type, StandardCharsets.UTF_8).trim()
                    if (rawUri.isNotEmpty()) {
                        return launchUriSticker(context, Uri.parse(rawUri), ndefMessage, uidBytes, aarPkg)
                    }
                }
                NdefRecord.TNF_MIME_MEDIA -> {
                    val mime = String(primary.type, StandardCharsets.US_ASCII).trim()
                    if (mime.equals("application/vnd.wfa.wsc", ignoreCase = true)) {
                        val (parsedSsid, parsedPass) = NdefCodec.extractWifiCredentials(primary.payload)
                        val finalSsid = parsedSsid.ifEmpty { payloadText }
                        val finalPass = parsedPass.ifEmpty { wifiPass }
                        return triggerWifi(context, finalSsid, finalPass)
                    }
                    return triggerMime(context, mime, ndefMessage, uidBytes, aarPkg)
                }
                NdefRecord.TNF_EXTERNAL_TYPE -> {
                    val extType = String(primary.type, StandardCharsets.UTF_8).trim()
                    if (extType == "android.com:pkg" && aarPkg != null) {
                        return launchPackage(context, aarPkg)
                    }
                    val extUri = Uri.parse("vnd.android.nfc://ext/$extType")
                    return launchUriSticker(context, extUri, ndefMessage, uidBytes, aarPkg)
                }
            }
        }

        // 2. Fallback to stored card metadata if NDEF message was absent
        return when (kind) {
            "url" -> {
                val trimmed = payloadText.trim()
                if (trimmed.isEmpty()) result(false, "链接为空，无法本机触发")
                else {
                    val full = if (trimmed.contains("://") || trimmed.startsWith("tel:") || trimmed.startsWith("mailto:")) {
                        trimmed
                    } else {
                        "https://$trimmed"
                    }
                    launchUriSticker(context, Uri.parse(full), ndefMessage, uidBytes, aarPkg)
                }
            }
            "wifi" -> triggerWifi(context, payloadText.trim(), wifiPass)
            "text" -> triggerText(context, payloadText, ndefMessage, uidBytes, aarPkg)
            else -> {
                if (aarPkg != null) launchPackage(context, aarPkg)
                else result(false, "该卡片仅含卡号 UID，没有可在本机触发的 NDEF 内容")
            }
        }
    }

    private fun launchUriSticker(
        context: Context,
        uri: Uri,
        ndefMessage: NdefMessage?,
        uidBytes: ByteArray?,
        aarPkg: String?
    ): JSONObject {
        val nfcExtras: (Intent) -> Unit = { intent ->
            if (ndefMessage != null) {
                intent.putExtra(NfcAdapter.EXTRA_NDEF_MESSAGES, arrayOf<Parcelable>(ndefMessage))
            }
            if (uidBytes != null && uidBytes.isNotEmpty()) {
                intent.putExtra(NfcAdapter.EXTRA_ID, uidBytes)
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }

        // 1. If AAR package is present, try targeted ACTION_NDEF_DISCOVERED first
        if (aarPkg != null) {
            val targeted = Intent(NfcAdapter.ACTION_NDEF_DISCOVERED, uri).apply {
                setPackage(aarPkg)
                nfcExtras(this)
            }
            if (tryStartActivity(context, targeted)) {
                return result(true, "已按原生 NFC 协议本机触发")
            }
        }

        // 2. Try native ACTION_NDEF_DISCOVERED (exact system NFC dispatch behavior)
        val ndefIntent = Intent(NfcAdapter.ACTION_NDEF_DISCOVERED, uri).apply(nfcExtras)
        if (tryStartActivity(context, ndefIntent)) {
            return result(true, "已按原生 NFC 协议本机触发")
        }

        // 3. Smart deep-link extraction (e.g., Alipay 碰一碰 https://render.alipay.com/...&scheme=alipay%3A%2F%2F...)
        val embeddedScheme = extractEmbeddedScheme(uri)
        if (embeddedScheme != null) {
            val schemeIntent = Intent(Intent.ACTION_VIEW, embeddedScheme).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (tryStartActivity(context, schemeIntent)) {
                return result(true, "已直达目标应用触发")
            }
        }

        // 4. Standard ACTION_VIEW (App Links / Browser / Dialer / Custom Scheme)
        val viewIntent = Intent(Intent.ACTION_VIEW, uri).apply {
            if (aarPkg != null) setPackage(aarPkg)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        if (tryStartActivity(context, viewIntent)) {
            return result(true, "已在本机打开对应链接")
        }

        // 5. Unscoped ACTION_VIEW fallback if AAR package wasn't installed
        if (aarPkg != null) {
            val fallbackView = Intent(Intent.ACTION_VIEW, uri).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (tryStartActivity(context, fallbackView)) {
                return result(true, "已在本机打开对应链接")
            }
        }

        return result(false, "未找到可处理该链接的应用：${uri.scheme ?: uri.toString()}")
    }

    private fun extractEmbeddedScheme(uri: Uri): Uri? {
        return try {
            val candidate = uri.getQueryParameter("scheme")?.trim() ?: return null
            val parsed = Uri.parse(candidate)
            val s = parsed.scheme?.lowercase() ?: return null
            if (s == "http" || s == "https" || s == "javascript" || s == "file") return null
            parsed
        } catch (_: Exception) {
            null
        }
    }

    private fun triggerWifi(context: Context, ssid: String, password: String): JSONObject {
        if (ssid.isBlank()) return result(false, "未解析到有效的 Wi-Fi 名称")

        if (password.isNotEmpty()) {
            copyToClipboard(context, "Wi-Fi 密码", password)
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                val builder = WifiNetworkSuggestion.Builder().setSsid(ssid)
                if (password.length >= 8) {
                    builder.setWpa2Passphrase(password)
                }
                val list = arrayListOf<Parcelable>(builder.build())
                val intent = Intent(Settings.ACTION_WIFI_ADD_NETWORKS).apply {
                    putParcelableArrayListExtra(Settings.EXTRA_WIFI_NETWORK_LIST, list)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                if (tryStartActivity(context, intent)) {
                    return result(true, "已拉起系统 Wi-Fi 连接确认：$ssid")
                }
            } catch (_: Exception) {
            }
        }

        val wifiSettings = Intent(Settings.ACTION_WIFI_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return if (tryStartActivity(context, wifiSettings)) {
            val suffix = if (password.isNotEmpty()) "（密码已复制）" else ""
            result(true, "已打开 Wi-Fi 设置：$ssid$suffix")
        } else {
            result(false, "无法打开系统 Wi-Fi 设置")
        }
    }

    private fun triggerText(
        context: Context,
        text: String,
        ndefMessage: NdefMessage?,
        uidBytes: ByteArray?,
        aarPkg: String?
    ): JSONObject {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return result(false, "文本内容为空")

        // If the stored text itself is a URI/deeplink, launch it directly
        if (Regex("^[a-zA-Z][a-zA-Z0-9+.-]*://.+").matches(trimmed) ||
            trimmed.startsWith("tel:") ||
            trimmed.startsWith("mailto:")
        ) {
            return launchUriSticker(context, Uri.parse(trimmed), ndefMessage, uidBytes, aarPkg)
        }

        copyToClipboard(context, "NFC 文本", trimmed)
        val preview = if (trimmed.length > 26) trimmed.take(26) + "…" else trimmed
        return result(true, "已本机触发并复制文本：$preview")
    }

    private fun triggerMime(
        context: Context,
        mime: String,
        ndefMessage: NdefMessage,
        uidBytes: ByteArray?,
        aarPkg: String?
    ): JSONObject {
        val intent = Intent(NfcAdapter.ACTION_NDEF_DISCOVERED).apply {
            type = mime
            if (aarPkg != null) setPackage(aarPkg)
            putExtra(NfcAdapter.EXTRA_NDEF_MESSAGES, arrayOf<Parcelable>(ndefMessage))
            if (uidBytes != null && uidBytes.isNotEmpty()) putExtra(NfcAdapter.EXTRA_ID, uidBytes)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        if (tryStartActivity(context, intent)) {
            return result(true, "已按 MIME ($mime) 本机触发")
        }
        if (aarPkg != null) {
            return launchPackage(context, aarPkg)
        }
        return result(false, "本机未找到可处理 $mime 的应用")
    }

    private fun launchPackage(context: Context, pkg: String): JSONObject {
        val launch = context.packageManager.getLaunchIntentForPackage(pkg)?.apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return if (launch != null && tryStartActivity(context, launch)) {
            result(true, "已启动关联应用：$pkg")
        } else {
            result(false, "本机未安装关联应用：$pkg")
        }
    }

    private fun decodeTextRecord(rec: NdefRecord): String {
        val payload = rec.payload
        if (payload.isEmpty()) return ""
        val isUtf16 = (payload[0].toInt() and 0x80) != 0
        val langLen = payload[0].toInt() and 0x3F
        if (1 + langLen > payload.size) return ""
        return String(
            payload,
            1 + langLen,
            payload.size - 1 - langLen,
            if (isUtf16) StandardCharsets.UTF_16 else StandardCharsets.UTF_8
        )
    }

    private fun tryStartActivity(context: Context, intent: Intent): Boolean {
        return try {
            context.startActivity(intent)
            true
        } catch (_: ActivityNotFoundException) {
            false
        } catch (_: SecurityException) {
            false
        } catch (_: Exception) {
            false
        }
    }

    private fun copyToClipboard(context: Context, label: String, text: String) {
        try {
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText(label, text))
        } catch (_: Exception) {
        }
    }

    private fun result(ok: Boolean, message: String): JSONObject = JSONObject().apply {
        put("ok", ok)
        put("message", message)
    }
}
