package com.nfcvault.app

import android.util.Log
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.net.wifi.WifiNetworkSuggestion
import android.nfc.NdefMessage
import android.nfc.NdefRecord
import android.nfc.NfcAdapter
import android.os.Build
import android.os.Parcelable
import android.os.PersistableBundle
import android.provider.Settings
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.nio.charset.StandardCharsets

/**
 * Simulates a local NFC tap on this device using a saved NDEF sticker payload,
 * without requiring the physical NFC sticker to be present.
 * Includes smart auto-play music deep-linking, WeChat shortcut routing, and Android 11+ safe app launching.
 */
object LocalTriggerEngine {

    private const val TAG = "LocalTriggerEngine"

    private const val PKG_WECHAT = "com.tencent.mm"
    private const val PKG_NETEASE = "com.netease.cloudmusic"
    private const val PKG_SPOTIFY = "com.spotify.music"
    private const val PKG_QQMUSIC = "com.tencent.qqmusic"
    private const val PKG_BILIBILI = "tv.danmaku.bili"
    private const val PKG_YOUTUBE = "com.google.android.youtube"
    private const val PKG_AMAP = "com.autonavi.minimap"
    private const val PKG_GOOGLE_MAPS = "com.google.android.apps.maps"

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

        val rawAarPkg = ndefMessage?.records?.firstOrNull { rec ->
            rec.tnf == NdefRecord.TNF_EXTERNAL_TYPE &&
                String(rec.type, StandardCharsets.US_ASCII) == "android.com:pkg"
        }?.let { String(it.payload, StandardCharsets.UTF_8).trim() }
        val aarPkg = sanitizeAarPackage(rawAarPkg, context.packageName)

        if (ndefMessage != null) {
            val primary = ndefMessage.records.firstOrNull()
            if (primary != null) {
            when (primary.tnf) {
                NdefRecord.TNF_WELL_KNOWN -> {
                    if (primary.type.contentEquals(NdefRecord.RTD_URI)) {
                        val rawUriStr = primary.toUri()?.toString().orEmpty()
                        val cleaned = extractCleanUri(rawUriStr)
                        if (cleaned != null) {
                            return launchUriSticker(context, cleaned, ndefMessage, uidBytes, aarPkg)
                        }
                    } else if (primary.type.contentEquals(NdefRecord.RTD_TEXT)) {
                        val text = decodeTextRecord(primary).ifEmpty { payloadText }
                        return triggerText(context, text, ndefMessage, uidBytes, aarPkg)
                    }
                }
                NdefRecord.TNF_ABSOLUTE_URI -> {
                    val rawUri = String(primary.type, StandardCharsets.UTF_8).trim()
                    val cleaned = extractCleanUri(rawUri)
                    if (cleaned != null) {
                        return launchUriSticker(context, cleaned, ndefMessage, uidBytes, aarPkg)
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
        }

        return when (kind) {
            "url" -> {
                val cleaned = extractCleanUri(payloadText)
                if (cleaned == null) result(false, "链接无效或为空，无法本机触发")
                else launchUriSticker(context, cleaned, ndefMessage, uidBytes, aarPkg)
            }
            "wifi" -> triggerWifi(context, payloadText, wifiPass)
            "text" -> triggerText(context, payloadText, ndefMessage, uidBytes, aarPkg)
            else -> {
                if (aarPkg != null) launchPackage(context, aarPkg)
                else result(false, "该卡片仅含卡号 UID，没有可在本机触发的内容")
            }
        }
    }

    private val EMBEDDED_SCHEME_TRUSTED_HOSTS = listOf(
        "alipay.com",
        "qr.alipay.com",
        "weixin.qq.com",
        "w.url.cn",
        "taobao.com",
        "tb.cn",
        "amap.com",
        "bilibili.com",
        "b23.tv",
        "music.163.com",
        "163cn.tv",
        "y.qq.com",
        "open.spotify.com",
    )

    internal fun matchesHostDomain(host: String, domain: String): Boolean = MediaLinkResolver.matchesDomain(host, domain)

    internal fun isTrustedEmbeddedSchemeHost(host: String): Boolean {
        val clean = host.trim().lowercase().trimEnd('.')
        if (clean.isEmpty()) return false
        return EMBEDDED_SCHEME_TRUSTED_HOSTS.any { matchesHostDomain(clean, it) }
    }

    internal fun sanitizeAarPackage(raw: String?, selfPackage: String): String? {
        val clean = raw?.trim().orEmpty()
        if (clean.isEmpty() || !AutomationEngine.PACKAGE_NAME_REGEX.matches(clean)) return null
        val lower = clean.lowercase()
        if (clean.equals(selfPackage, ignoreCase = true) || lower.startsWith("com.nfcvault.") || lower.startsWith("com.nfcvaultx.")) {
            return null
        }
        return clean
    }

    internal fun validateTriggerUriString(raw: String): String? =
        UriSafetyPolicy.extractAndValidateTriggerUri(raw, allowInternal = true)

    internal fun validateEmbeddedSchemeParam(rawSchemeParam: String?): String? =
        UriSafetyPolicy.validateEmbeddedAppScheme(rawSchemeParam)

    private fun extractCleanUri(raw: String): Uri? {
        val candidate = validateTriggerUriString(raw) ?: return null
        return try {
            Uri.parse(candidate)
        } catch (_: Exception) {
            null
        }
    }

    private fun launchUriSticker(
        context: Context,
        uri: Uri,
        ndefMessage: NdefMessage?,
        uidBytes: ByteArray?,
        aarPkg: String?
    ): JSONObject {
        val rawStr = uri.toString()

        // 0. Dedicated WeChat Shortcut Routing
        if (rawStr.startsWith("weixin://", ignoreCase = true)) {
            val handled = handleWeChatShortcut(context, rawStr)
            if (handled != null) return handled
        }

        // 0.2 Direct Dial / SMS Compose (bypasses ACTION_NDEF_DISCOVERED self-loop & pre-fills sms_body)
        val directComm = NdefDirectTriggerActivity.parseDirectCommUri(rawStr)
        if (directComm != null) {
            if (NdefDirectTriggerActivity.launchDirectComm(context, directComm)) {
                return result(
                    true,
                    if (directComm.action == NdefDirectTriggerActivity.ACTION_DIAL_SPEC) "已拉起系统拨号盘" else "已拉起系统短信编辑"
                )
            }
            return result(false, "未找到可用的系统电话或短信应用")
        }

        // 0.5 Smart Music / Video / Navigation App Direct Launch (works even on legacy HTTPS cards!)
        val directMusic = resolveDirectMediaIntent(uri)
        if (directMusic != null) {
            val (directUri, targetPkg) = directMusic
            val candidates = buildList {
                add(directUri)
                val directStr = directUri.toString()
                if (directUri.scheme.equals("orpheus", ignoreCase = true) &&
                    directStr.contains("/?autoplay=1", ignoreCase = true)
                ) {
                    add(Uri.parse(directStr.replace("/?autoplay=1", "", ignoreCase = true)))
                }
            }
            for (cand in candidates) {
                val targetedView = Intent(Intent.ACTION_VIEW, cand).apply {
                    if (targetPkg.isNotEmpty()) setPackage(targetPkg)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                if (tryStartActivity(context, targetedView)) {
                    return result(true, "已直达应用打开")
                }
                val openView = Intent(Intent.ACTION_VIEW, cand).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                if (tryStartActivity(context, openView)) {
                    return result(true, "已直达应用打开")
                }
            }
        }

        val nfcExtras: (Intent) -> Unit = { intent ->
            if (ndefMessage != null) {
                intent.putExtra(NfcAdapter.EXTRA_NDEF_MESSAGES, arrayOf<Parcelable>(ndefMessage))
            }
            if (uidBytes != null && uidBytes.isNotEmpty()) {
                intent.putExtra(NfcAdapter.EXTRA_ID, uidBytes)
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }

        val scheme = uri.scheme?.lowercase().orEmpty()
        val isHttp = scheme == "http" || scheme == "https"
        if (aarPkg != null && !isHttp) {
            val directView = Intent(Intent.ACTION_VIEW, uri).apply {
                setPackage(aarPkg)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (tryStartActivity(context, directView)) {
                return result(true, "已直达关联应用触发")
            }
            if (scheme == "orpheus" && rawStr.contains("/?autoplay=1", ignoreCase = true)) {
                val plainOrpheus = Uri.parse(rawStr.replace("/?autoplay=1", "", ignoreCase = true))
                val altView = Intent(Intent.ACTION_VIEW, plainOrpheus).apply {
                    setPackage(aarPkg)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                if (tryStartActivity(context, altView)) {
                    return result(true, "已直达关联应用触发")
                }
            }
        }

        if (aarPkg != null) {
            val targeted = Intent(NfcAdapter.ACTION_NDEF_DISCOVERED, uri).apply {
                setPackage(aarPkg)
                nfcExtras(this)
            }
            if (tryStartActivity(context, targeted)) {
                return result(true, "已触发原生 NFC 协议")
            }
        }

        val embeddedScheme = extractEmbeddedScheme(uri)
        if (embeddedScheme != null) {
            val schemeIntent = Intent(Intent.ACTION_VIEW, embeddedScheme).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (tryStartActivity(context, schemeIntent)) {
                return result(true, "已直达目标应用触发")
            }
        }

        val ndefIntent = Intent(NfcAdapter.ACTION_NDEF_DISCOVERED, uri).apply(nfcExtras)
        if (tryStartActivity(context, ndefIntent)) {
            return result(true, "已触发原生 NFC 协议")
        }

        val viewIntent = Intent(Intent.ACTION_VIEW, uri).apply {
            if (aarPkg != null) setPackage(aarPkg)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        if (tryStartActivity(context, viewIntent)) {
            return result(true, "已在本机打开对应链接")
        }

        if (aarPkg != null) {
            val fallbackView = Intent(Intent.ACTION_VIEW, uri).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (tryStartActivity(context, fallbackView)) {
                return result(true, "已在本机打开对应链接")
            }
        }

        return result(false, "未找到可处理「${scheme.ifEmpty { "此协议" }}」的应用")
    }

    private fun resolveDirectMediaIntent(uri: Uri): Pair<Uri, String>? {
        val raw = uri.toString()
        val host = uri.host?.lowercase().orEmpty()

        if (matchesHostDomain(host, "music.163.com")) {
            val songId = Regex("""(?:[?&]id=|/(?:song|playlist|album|djradio|program)/)(\d+)""", RegexOption.IGNORE_CASE).find(raw)?.groupValues?.get(1)
            val isPlaylist = raw.contains("playlist", ignoreCase = true)
            val isAlbum = raw.contains("album", ignoreCase = true)
            val isRadio = raw.contains("djradio", ignoreCase = true) || raw.contains("program", ignoreCase = true)
            if (songId != null) {
                val target = when {
                    isPlaylist -> "orpheus://playlist/$songId"
                    isAlbum -> "orpheus://album/$songId"
                    isRadio -> "orpheus://djradio/$songId"
                    else -> "orpheus://song/$songId/?autoplay=1"
                }
                return Uri.parse(target) to PKG_NETEASE
            }
        }

        if (matchesHostDomain(host, "open.spotify.com")) {
            val m = Regex("""/(track|playlist|album|episode|show|artist)/([A-Za-z0-9]+)""", RegexOption.IGNORE_CASE).find(raw)
            if (m != null) {
                val type = m.groupValues[1].lowercase()
                val id = m.groupValues[2]
                val target = if (type == "track" || type == "episode" || type == "artist") {
                    "spotify:$type:$id"
                } else {
                    "spotify:$type:$id:play"
                }
                return Uri.parse(target) to PKG_SPOTIFY
            }
        }

        if (matchesHostDomain(host, "bilibili.com")) {
            val bv = Regex("""/video/(BV[0-9A-Za-z]+)""").find(raw)?.groupValues?.get(1)
            if (bv != null) return Uri.parse("bilibili://video/$bv") to PKG_BILIBILI
            val av = Regex("""/video/av(\d+)""", RegexOption.IGNORE_CASE).find(raw)?.groupValues?.get(1)
            if (av != null) return Uri.parse("bilibili://video/$av") to PKG_BILIBILI
        }

        if (matchesHostDomain(host, "y.qq.com")) {
            val detailToken = Regex("""songDetail/([A-Za-z0-9]+)""", RegexOption.IGNORE_CASE).find(raw)?.groupValues?.get(1)?.trim()
            val rawMid = detailToken?.takeIf { !it.all(Char::isDigit) }
                ?: Regex("""[?&]songmid=([A-Za-z0-9]+)""", RegexOption.IGNORE_CASE).find(raw)?.groupValues?.get(1)
                ?: uri.getQueryParameter("songmid")
            val cleanMid = rawMid?.trim()?.takeIf { Regex("^[A-Za-z0-9]{1,64}$").matches(it) }
            val songId = Regex("""[?&]songid=(\d+)(?:&|#|$)""", RegexOption.IGNORE_CASE).find(raw)?.groupValues?.get(1)
                ?: detailToken?.takeIf { it.isNotEmpty() && it.all(Char::isDigit) }
                ?: uri.getQueryParameter("songid")?.trim()
            if (cleanMid != null) {
                val pJson = JSONObject()
                    .put("song", JSONArray().put(JSONObject().put("type", "0").put("songmid", cleanMid)))
                    .put("action", "play")
                    .toString()
                return Uri.parse("qqmusic://qq.com/media/playSonglist?p=${Uri.encode(pJson)}") to PKG_QQMUSIC
            }
            val cleanSongId = songId?.takeIf { it.isNotEmpty() && it.length <= 20 && it.all(Char::isDigit) }?.toLongOrNull()
            if (cleanSongId != null) {
                val pJson = JSONObject()
                    .put("song", JSONArray().put(JSONObject().put("type", "0").put("songid", cleanSongId)))
                    .put("action", "play")
                    .toString()
                return Uri.parse("qqmusic://qq.com/media/playSonglist?p=${Uri.encode(pJson)}") to PKG_QQMUSIC
            }
        }

        if (matchesHostDomain(host, "youtube.com") || matchesHostDomain(host, "youtu.be")) {
            return uri to PKG_YOUTUBE
        }

        if (matchesHostDomain(host, "uri.amap.com")) {
            val path = uri.path?.lowercase().orEmpty()
            if (path.contains("navigation")) {
                val toParam = uri.getQueryParameter("to")?.trim().orEmpty()
                val parts = toParam.split(",")
                if (parts.size >= 2) {
                    val lon = parts[0].trim().toDoubleOrNull()
                    val lat = parts[1].trim().toDoubleOrNull()
                    if (lon != null && lat != null && lon.isFinite() && lat.isFinite() &&
                        lat in -90.0..90.0 && lon in -180.0..180.0
                    ) {
                        val poi = parts.getOrNull(2)?.trim().orEmpty().ifEmpty { "目的地" }
                        val navUri = "androidamap://navi?sourceApplication=NFCVault&poiname=${Uri.encode(poi)}&lat=$lat&lon=$lon&dev=0&style=2"
                        return Uri.parse(navUri) to PKG_AMAP
                    }
                }
            } else if (path.contains("search")) {
                val kw = uri.getQueryParameter("keyword")?.trim().orEmpty()
                if (kw.isNotEmpty()) {
                    val searchUri = "androidamap://keywordNavi?sourceApplication=NFCVault&keyword=${Uri.encode(kw)}&style=2"
                    return Uri.parse(searchUri) to PKG_AMAP
                }
            }
        }

        if (matchesHostDomain(host, "maps.google.com") ||
            (matchesHostDomain(host, "google.com") && uri.path?.startsWith("/maps", ignoreCase = true) == true)
        ) {
            return uri to PKG_GOOGLE_MAPS
        }

        return null
    }

    private fun handleWeChatShortcut(context: Context, rawUri: String): JSONObject? {
        val lower = rawUri.lowercase()

        if (lower.startsWith("weixin://scanqrcode")) {
            val scanIntent = Intent().apply {
                component = ComponentName(PKG_WECHAT, "com.tencent.mm.ui.LauncherUI")
                putExtra("LauncherUI.From.Scaner.Shortcut", true)
                action = Intent.ACTION_VIEW
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            }
            if (tryStartActivity(context, scanIntent)) {
                return result(true, "已拉起微信扫一扫")
            }
            val viewScan = Intent(Intent.ACTION_VIEW, Uri.parse(rawUri)).apply {
                setPackage(PKG_WECHAT)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (tryStartActivity(context, viewScan)) {
                return result(true, "已拉起微信扫一扫")
            }
            return launchPackage(context, PKG_WECHAT)
        }

        return null
    }

    private fun extractEmbeddedScheme(uri: Uri): Uri? {
        return try {
            val scheme = uri.scheme?.lowercase().orEmpty()
            if (scheme != "http" && scheme != "https") return null
            val host = uri.host?.trim().orEmpty()
            if (!isTrustedEmbeddedSchemeHost(host)) return null
            val safeCandidate = validateEmbeddedSchemeParam(uri.getQueryParameter("scheme")) ?: return null
            Uri.parse(safeCandidate)
        } catch (_: Exception) {
            null
        }
    }

    private fun triggerWifi(context: Context, ssid: String, password: String): JSONObject {
        if (ssid.isBlank()) return result(false, "未解析到有效的 Wi-Fi 名称")

        if (password.isNotEmpty()) {
            copyToClipboard(context, "Wi-Fi 密码", password, sensitive = true)
        }

        if (password.isNotEmpty() && password.length < 8) {
            val wifiSettings = Intent(Settings.ACTION_WIFI_SETTINGS).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
            tryStartActivity(context, wifiSettings)
            return result(false, "Wi-Fi WPA2 密码不足 8 位，已复制密码并打开系统设置，请手动连接")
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
            } catch (e: Exception) {
                Log.w(TAG, "Wi-Fi suggestion panel launch failed", e)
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

        val extracted = extractCleanUri(trimmed)
        val lower = trimmed.lowercase()
        if (extracted != null && (
                lower.contains("://") ||
                lower.startsWith("tel:") ||
                lower.startsWith("mailto:") ||
                lower.startsWith("sms:") ||
                lower.startsWith("smsto:") ||
                lower.startsWith("geo:") ||
                lower.startsWith("spotify:")
            )
        ) {
            return launchUriSticker(context, extracted, ndefMessage, uidBytes, aarPkg)
        }

        copyToClipboard(context, "NFC 文本", trimmed)
        val preview = if (trimmed.length > 22) trimmed.take(22) + "…" else trimmed
        return result(true, "已复制文本：$preview")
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
            return result(true, "已按 $mime 协议触发")
        }
        if (aarPkg != null) {
            return launchPackage(context, aarPkg)
        }
        return result(false, "本机未找到可处理此类型的应用")
    }

    private fun launchPackage(context: Context, pkg: String): JSONObject {
        val pm = context.packageManager
        val launch = pm.getLaunchIntentForPackage(pkg)?.apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        if (launch != null && tryStartActivity(context, launch)) {
            return result(true, "已启动关联应用")
        }
        val mainIntent = Intent(Intent.ACTION_MAIN).apply {
            addCategory(Intent.CATEGORY_LAUNCHER)
            setPackage(pkg)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        if (tryStartActivity(context, mainIntent)) {
            return result(true, "已启动关联应用")
        }
        return result(false, "未找到已安装应用：$pkg")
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

    private fun copyToClipboard(context: Context, label: String, text: String, sensitive: Boolean = false) {
        try {
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val clip = ClipData.newPlainText(label, text)
            if (sensitive && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                clip.description.extras = PersistableBundle().apply {
                    putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
                }
            }
            cm.setPrimaryClip(clip)
        } catch (e: Exception) {
            Log.w(TAG, "Clipboard copy failed (err=${e.javaClass.simpleName})")
        }
    }

    private fun result(ok: Boolean, message: String): JSONObject = JSONObject().apply {
        put("ok", ok)
        put("message", message)
    }
}
