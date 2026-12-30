package com.nfcvault.app

import android.util.Log
import java.net.URL
import java.net.URLEncoder
import org.json.JSONObject

/**
 * Multi-platform media link short-URL expander & metadata/cover extractor
 * supporting NetEase Cloud Music, QQ Music, Spotify (oEmbed), Bilibili, Apple Music, and YouTube.
 * All outbound requests route through [PinnedHttpsClient] under a single shared deadline.
 */
internal object MediaLinkResolver {

    private const val TAG = "MediaLinkResolver"
    private const val TOTAL_FETCH_BUDGET_MS = 18_000L
    private const val MAX_META_SCAN_CHARS = 256 * 1024

    data class MediaFetchResult(
        val fileName: String? = null,
        val title: String = "",
        val resolvedUrl: String = "",
        val error: String = "",
    )

    private data class PageMediaMeta(
        var imgUrl: String?,
        var title: String,
        var resolvedUrl: String,
        var imgBaseUrl: URL,
    )

    private val TRUSTED_MEDIA_UPGRADE_HOSTS = listOf(
        "music.163.com",
        "163cn.tv",
        "music.126.net",
        "y.qq.com",
        "gtimg.cn",
        "qpic.cn",
        "bilibili.com",
        "b23.tv",
        "hdslb.com",
        "open.spotify.com",
        "spotify.link",
        "spoti.fi",
        "scdn.co",
        "music.apple.com",
        "mzstatic.com",
        "youtube.com",
        "youtu.be",
        "ytimg.com",
    )

    private val SPOTIFY_PATH_RE = Regex("""/(track|album|playlist|episode|show|artist)/([A-Za-z0-9]+)""", RegexOption.IGNORE_CASE)
    private val NETEASE_EXPLICIT_RE = Regex("""/(song|playlist|album|djradio|program)(?:/|\?[^"'<>\s]{0,200}?\bid=)(\d+)""", RegexOption.IGNORE_CASE)
    private val NETEASE_QUERY_ID_RE = Regex("""[?&]id=(\d+)""", RegexOption.IGNORE_CASE)
    private val QQ_DETAIL_RE = Regex("""songDetail/([A-Za-z0-9]{8,24})""", RegexOption.IGNORE_CASE)
    private val QQ_SONGMID_Q_RE = Regex("""[?&]songmid=([A-Za-z0-9]{8,24})""", RegexOption.IGNORE_CASE)
    private val QQ_SONGID_Q_RE = Regex("""[?&]songid=(\d{4,20})(?:&|#|$)""", RegexOption.IGNORE_CASE)
    private val QQ_DETAIL_ID_RE = Regex("""songDetail/(\d{4,20})(?:[/?#]|$)""", RegexOption.IGNORE_CASE)
    private val QQ_JSON_MID_RE = Regex("""["']songmid["']\s*:\s*["']([A-Za-z0-9]{10,20})["']""", RegexOption.IGNORE_CASE)
    private val QQ_TRACK_INFO_MID_RE = Regex("""["']track_info["']\s*:\s*\{[^}]{0,300}["']mid["']\s*:\s*["']([A-Za-z0-9]{10,20})["']""", RegexOption.IGNORE_CASE)
    private val QQ_JSON_SID_RE = Regex("""["']songid["']\s*:\s*"?(\d{4,20})"?""", RegexOption.IGNORE_CASE)
    private val QQ_DIRECT_COVER_RE = Regex(
        """(?:https?:)?(?://|\\/\\/)y\.gtimg\.cn(?:/|\\/)music(?:/|\\/)photo_new(?:/|\\/)T002R[0-9x]+M000[A-Za-z0-9._-]+\.(?:jpg|jpeg|png|webp)""",
        RegexOption.IGNORE_CASE
    )
    private val QQ_ALBUMMID_RE = Regex("""["']albummid["']\s*:\s*["']([A-Za-z0-9]{10,24})["']""", RegexOption.IGNORE_CASE)
    private val QQ_ALBUM_OBJ_MID_RE = Regex("""["']album["']\s*:\s*\{[^}]{0,300}["']mid["']\s*:\s*["']([A-Za-z0-9]{10,24})["']""", RegexOption.IGNORE_CASE)
    private val QQ_PMID_RE = Regex("""["']pmid["']\s*:\s*["']([A-Za-z0-9_]{10,32})["']""", RegexOption.IGNORE_CASE)
    private val BILI_BV_RE = Regex("""/video/(BV[0-9A-Za-z]+)""", RegexOption.IGNORE_CASE)
    private val BILI_AV_RE = Regex("""/video/av(\d+)""", RegexOption.IGNORE_CASE)
    private val BILI_THUMB_SUFFIX_RE = Regex("""@\d+w_\d+h[^"'\s]*$""", RegexOption.IGNORE_CASE)
    private val ICO_EXT_RE = Regex("""\.ico(?:[?#]|$)""", RegexOption.IGNORE_CASE)

    private val META_IMG_PATTERNS = listOf(
        Regex("""<meta[^>]{1,400}property=["']og:image["'][^>]{1,400}content=["']([^"']{1,512})["']""", RegexOption.IGNORE_CASE),
        Regex("""<meta[^>]{1,400}content=["']([^"']{1,512})["'][^>]{1,400}property=["']og:image["']""", RegexOption.IGNORE_CASE),
        Regex("""<meta[^>]{1,400}name=["']twitter:image["'][^>]{1,400}content=["']([^"']{1,512})["']""", RegexOption.IGNORE_CASE),
        Regex("""<meta[^>]{1,400}content=["']([^"']{1,512})["'][^>]{1,400}name=["']twitter:image["']""", RegexOption.IGNORE_CASE),
        Regex("""<meta[^>]{1,400}itemprop=["']image["'][^>]{1,400}content=["']([^"']{1,512})["']""", RegexOption.IGNORE_CASE),
        Regex("""<meta[^>]{1,400}content=["']([^"']{1,512})["'][^>]{1,400}itemprop=["']image["']""", RegexOption.IGNORE_CASE),
    )
    private val JSON_IMG_PATTERNS = listOf(
        Regex("""["']images["']\s*:\s*\[\s*["']((?:https?:)?(?://|\\/|\\u002[fF])[^"']{4,512})["']"""),
        Regex("""["'](?:picUrl|pic_url|coverImgUrl|imgurl)["']\s*:\s*["']((?:https?:)?(?://|\\/|\\u002[fF])[^"']{4,512})["']"""),
        Regex("""["']pic["']\s*:\s*["']((?:https?:)?(?://|\\/|\\u002[fF])[^"']{4,256}(?:hdslb\.com|music\.126\.net|gtimg\.cn|qpic\.cn|scdn\.co)[^"']{0,256})["']"""),
    )
    private val META_TITLE_PATTERNS = listOf(
        Regex("""<meta[^>]{1,400}property=["']og:title["'][^>]{1,400}content=["']([^"']{1,300})["']""", RegexOption.IGNORE_CASE),
        Regex("""<meta[^>]{1,400}content=["']([^"']{1,300})["'][^>]{1,400}property=["']og:title["']""", RegexOption.IGNORE_CASE),
        Regex("""<meta[^>]{1,400}name=["']twitter:title["'][^>]{1,400}content=["']([^"']{1,300})["']""", RegexOption.IGNORE_CASE),
        Regex("""<meta[^>]{1,400}content=["']([^"']{1,300})["'][^>]{1,400}name=["']twitter:title["']""", RegexOption.IGNORE_CASE),
        Regex("""<title[^>]{0,120}>([^<]{1,300})</title>""", RegexOption.IGNORE_CASE),
    )
    private val DEC_ENTITY_RE = Regex("""&#(\d{2,7});""")
    private val HEX_ENTITY_RE = Regex("""&#x([0-9a-fA-F]{2,6});""")
    private val WHITESPACE_RE = Regex("""\s+""")
    private val SPOTIFY_BY_RE = Regex("""\s*-\s*(?:song and lyrics|song|single|album|playlist|podcast|episode)\s+by\s+.+?\s*\|\s*Spotify$""", RegexOption.IGNORE_CASE)
    private val SPOTIFY_TAIL_RE = Regex("""\s*\|\s*Spotify$""", RegexOption.IGNORE_CASE)
    private val NETEASE_KIND_TAIL_RE = Regex("""\s*-\s*(?:单曲|歌单|专辑|播客|声音)\s*-\s*网易云音乐$""")
    private val NETEASE_TAIL_RE = Regex("""\s*-\s*网易云音乐$""")
    private val QQ_TAIL_RE = Regex("""\s*[-_]\s*QQ音乐.*$""", RegexOption.IGNORE_CASE)
    private val BILI_FULL_TAIL_RE = Regex("""_哔哩哔哩_bilibili$""", RegexOption.IGNORE_CASE)
    private val BILI_TAIL_RE = Regex("""[-_]\s*哔哩哔哩$""")
    private val APPLE_BY_RE = Regex("""\s*-\s*(?:Song|Album|Single|EP|Playlist)\s+by\s+.+?\s*-\s*Apple Music$""", RegexOption.IGNORE_CASE)
    private val APPLE_TAIL_RE = Regex("""\s*(?:on|-)\s*Apple Music$""", RegexOption.IGNORE_CASE)
    private val YT_TAIL_RE = Regex("""\s*-\s*YouTube$""", RegexOption.IGNORE_CASE)
    private val OST_PAREN_TAIL_RE = Regex("""\s*[(\（][^()\（\）]*《[^》]+》[^()\（\）]*[)\）]\s*$""")
    private val GENERIC_TITLES = setOf("spotify", "apple music", "youtube", "网易云音乐", "qq音乐", "qq 音乐", "哔哩哔哩", "bilibili", "404")

    private fun fetchUrl(url: String, maxBytes: Int, deadlineNanos: Long): Triple<ByteArray, String, URL>? =
        PinnedHttpsClient.downloadBounded(url, maxBytes, ::upgradeTrustedMediaUrl, deadlineNanos)

    fun fetchMediaMetadataFromUrl(rawUrl: String, importImageBytes: (ByteArray) -> String?): MediaFetchResult {
        val upgraded = upgradeTrustedMediaUrl(rawUrl.trim())
        if (!upgraded.startsWith("https://", ignoreCase = true)) {
            return MediaFetchResult(error = "仅支持 HTTPS 网址抓取封面")
        }
        val deadlineNanos = System.nanoTime() + TOTAL_FETCH_BUDGET_MS * 1_000_000L
        return try {
            tryFetchSpotifyOembed(upgraded, importImageBytes, deadlineNanos)?.let { return it }

            val (htmlBytes, contentType, finalPageUrl) = fetchUrl(upgraded, maxBytes = 2 * 1024 * 1024, deadlineNanos)
                ?: return MediaFetchResult(error = "无法连接音乐平台页面")
            val initialUrl = finalPageUrl.toString()
            if (contentType.startsWith("image/", ignoreCase = true)) {
                val saved = importImageBytes(htmlBytes)
                return if (saved != null) {
                    MediaFetchResult(fileName = saved, resolvedUrl = initialUrl)
                } else {
                    MediaFetchResult(resolvedUrl = initialUrl, error = "封面图片解码失败")
                }
            }

            val html = String(htmlBytes, Charsets.UTF_8)
            val finalHost = finalPageUrl.host?.lowercase().orEmpty()
            val meta = PageMediaMeta(
                imgUrl = extractCoverImageUrl(html, finalHost),
                title = extractPageTitle(html, finalHost),
                resolvedUrl = initialUrl,
                imgBaseUrl = finalPageUrl,
            )

            enrichSpotifyLanding(meta, deadlineNanos)
            if (matchesDomain(finalHost, "music.163.com")) enrichNetEase(meta, html, finalPageUrl, deadlineNanos)
            if (matchesDomain(finalHost, "y.qq.com")) enrichQqMusic(meta, html, finalPageUrl, deadlineNanos)
            if (matchesDomain(finalHost, "bilibili.com")) canonicalizeBilibili(meta)

            downloadResolvedCover(meta, importImageBytes, deadlineNanos)
        } catch (e: PinnedHttpsClient.OversizedPayloadException) {
            MediaFetchResult(error = e.message ?: "封面资源超过大小限制")
        } catch (e: Exception) {
            Log.w(TAG, "fetchMediaMetadataFromUrl failed", e)
            MediaFetchResult(error = "封面抓取失败，请检查网络连接")
        }
    }

    private fun tryFetchSpotifyOembed(
        upgradedUrl: String,
        importImageBytes: (ByteArray) -> String?,
        deadlineNanos: Long,
    ): MediaFetchResult? {
        val spotifyCanonical = extractCanonicalSpotifyUrl(upgradedUrl) ?: return null
        val oembedUrl = "https://open.spotify.com/oembed?url=${URLEncoder.encode(spotifyCanonical, "UTF-8")}"
        val oembedRes = fetchUrl(oembedUrl, maxBytes = 256 * 1024, deadlineNanos) ?: return null
        val oembedJson = try { JSONObject(String(oembedRes.first, Charsets.UTF_8)) } catch (_: Exception) { null }
        val oTitle = cleanMediaTitle(oembedJson?.optString("title", "").orEmpty(), "open.spotify.com")
        val oThumb = oembedJson?.optString("thumbnail_url", "").orEmpty().trim()
        if (oTitle.isEmpty() || oThumb.isEmpty()) return null

        val safeThumb = resolveOgImageUrl(oembedRes.third, oThumb)
            ?: return MediaFetchResult(fileName = null, title = oTitle, resolvedUrl = spotifyCanonical, error = "仅支持 HTTPS 封面图地址")
        val imgRes = try {
            fetchUrl(safeThumb, maxBytes = 4 * 1024 * 1024, deadlineNanos)
        } catch (e: PinnedHttpsClient.OversizedPayloadException) {
            return MediaFetchResult(fileName = null, title = oTitle, resolvedUrl = spotifyCanonical, error = e.message ?: "封面资源超过大小限制")
        } catch (_: Exception) {
            null
        } ?: return MediaFetchResult(fileName = null, title = oTitle, resolvedUrl = spotifyCanonical, error = "封面图下载失败或超时")

        val saved = importImageBytes(imgRes.first)
        return if (saved != null) {
            MediaFetchResult(fileName = saved, title = oTitle, resolvedUrl = spotifyCanonical)
        } else {
            MediaFetchResult(fileName = null, title = oTitle, resolvedUrl = spotifyCanonical, error = "封面图格式不支持")
        }
    }

    private fun enrichSpotifyLanding(meta: PageMediaMeta, deadlineNanos: Long) {
        val landedSpotify = extractCanonicalSpotifyUrl(meta.resolvedUrl) ?: return
        meta.resolvedUrl = landedSpotify
        if (meta.imgUrl != null && meta.title.isNotEmpty()) return
        try {
            val oembedUrl = "https://open.spotify.com/oembed?url=${URLEncoder.encode(landedSpotify, "UTF-8")}"
            val oembedRes = fetchUrl(oembedUrl, maxBytes = 256 * 1024, deadlineNanos) ?: return
            val oembedJson = try { JSONObject(String(oembedRes.first, Charsets.UTF_8)) } catch (_: Exception) { null }
            val oTitle = cleanMediaTitle(oembedJson?.optString("title", "").orEmpty(), "open.spotify.com")
            val oThumb = oembedJson?.optString("thumbnail_url", "").orEmpty().trim()
            if (meta.title.isEmpty() && oTitle.isNotEmpty()) meta.title = oTitle
            if (meta.imgUrl == null && oThumb.isNotEmpty()) {
                meta.imgUrl = oThumb
                meta.imgBaseUrl = oembedRes.third
            }
        } catch (_: Exception) {
            // Keep expanded URL & any HTML metadata even if secondary oEmbed fetch fails
        }
    }

    private fun enrichNetEase(meta: PageMediaMeta, html: String, finalPageUrl: URL, deadlineNanos: Long) {
        val (neType, neId) = extractNetEaseMediaId(meta.resolvedUrl, allowGenericFallback = true)
            ?: extractNetEaseMediaId(html.take(MAX_META_SCAN_CHARS), allowGenericFallback = false)
            ?: return
        val canonicalNeUrl = "https://music.163.com/$neType?id=$neId"
        meta.resolvedUrl = canonicalNeUrl
        val alreadyCanonicalPage = finalPageUrl.host.equals("music.163.com", ignoreCase = true) &&
            finalPageUrl.path.equals("/$neType", ignoreCase = true)
        if (!alreadyCanonicalPage && (meta.imgUrl == null || meta.title.isEmpty())) {
            try {
                val deskRes = fetchUrl(canonicalNeUrl, maxBytes = 2 * 1024 * 1024, deadlineNanos)
                if (deskRes != null) {
                    val deskHtml = String(deskRes.first, Charsets.UTF_8)
                    if (meta.imgUrl == null) {
                        meta.imgUrl = extractCoverImageUrl(deskHtml, "music.163.com")
                        if (meta.imgUrl != null) meta.imgBaseUrl = deskRes.third
                    }
                    if (meta.title.isEmpty()) {
                        meta.title = extractPageTitle(deskHtml, "music.163.com")
                    }
                }
            } catch (_: Exception) {
                // Preserve resolvedUrl & prior title when desktop page exceeds limit or fails
            }
        }
        if (neType == "song" && (meta.imgUrl == null || meta.title.isEmpty())) {
            try {
                val apiUrl = "https://music.163.com/api/song/detail/?id=$neId&ids=%5B$neId%5D"
                val apiRes = fetchUrl(apiUrl, maxBytes = 256 * 1024, deadlineNanos)
                if (apiRes != null) {
                    val (apiTitle, apiPic) = parseNetEaseSongDetailJson(String(apiRes.first, Charsets.UTF_8))
                    if (meta.title.isEmpty() && apiTitle.isNotEmpty()) meta.title = apiTitle
                    if (meta.imgUrl == null && apiPic != null) {
                        meta.imgUrl = apiPic
                        meta.imgBaseUrl = apiRes.third
                    }
                }
            } catch (_: Exception) {
                // Preserve resolvedUrl & prior title when song detail API fails
            }
        }
    }

    private fun enrichQqMusic(meta: PageMediaMeta, html: String, finalPageUrl: URL, deadlineNanos: Long) {
        val (mid, sid) = extractQqMusicIds(meta.resolvedUrl, html)
        if (mid.isNotEmpty()) {
            meta.resolvedUrl = "https://y.qq.com/n/ryqq/songDetail/$mid"
        } else if (sid.isNotEmpty() && !meta.resolvedUrl.contains("songid=", ignoreCase = true)) {
            meta.resolvedUrl = "https://i.y.qq.com/v8/playsong.html?songid=$sid"
        }
        if (meta.imgUrl == null) {
            meta.imgUrl = extractQqAlbumCoverUrl(html)
        }
        if ((meta.imgUrl == null || meta.title.isEmpty()) && mid.isNotEmpty() && !finalPageUrl.path.contains("songDetail", ignoreCase = true)) {
            try {
                val detailRes = fetchUrl("https://y.qq.com/n/ryqq/songDetail/$mid", maxBytes = 2 * 1024 * 1024, deadlineNanos)
                if (detailRes != null) {
                    val detailHtml = String(detailRes.first, Charsets.UTF_8)
                    if (meta.imgUrl == null) {
                        meta.imgUrl = extractCoverImageUrl(detailHtml, "y.qq.com") ?: extractQqAlbumCoverUrl(detailHtml)
                        if (meta.imgUrl != null) meta.imgBaseUrl = detailRes.third
                    }
                    if (meta.title.isEmpty()) {
                        meta.title = extractPageTitle(detailHtml, "y.qq.com")
                    }
                }
            } catch (_: Exception) {
                // Preserve resolvedUrl & prior title when detail page exceeds limit or fails
            }
        }
    }

    private fun canonicalizeBilibili(meta: PageMediaMeta) {
        val bv = BILI_BV_RE.find(meta.resolvedUrl)?.groupValues?.get(1)
        val av = BILI_AV_RE.find(meta.resolvedUrl)?.groupValues?.get(1)
        if (bv != null) meta.resolvedUrl = "https://www.bilibili.com/video/$bv"
        else if (av != null) meta.resolvedUrl = "https://www.bilibili.com/video/av$av"
    }

    private fun downloadResolvedCover(
        meta: PageMediaMeta,
        importImageBytes: (ByteArray) -> String?,
        deadlineNanos: Long,
    ): MediaFetchResult {
        val rawImg = meta.imgUrl ?: return MediaFetchResult(
            fileName = null, title = meta.title, resolvedUrl = meta.resolvedUrl, error = "页面未提供可公开读取的封面图"
        )
        val resolvedImgUrl = resolveOgImageUrl(meta.imgBaseUrl, rawImg) ?: return MediaFetchResult(
            fileName = null, title = meta.title, resolvedUrl = meta.resolvedUrl, error = "仅支持 HTTPS 封面图地址"
        )
        val imgBytes = try {
            fetchUrl(resolvedImgUrl, maxBytes = 4 * 1024 * 1024, deadlineNanos)?.first ?: return MediaFetchResult(
                fileName = null, title = meta.title, resolvedUrl = meta.resolvedUrl, error = "封面图下载失败或超时"
            )
        } catch (e: PinnedHttpsClient.OversizedPayloadException) {
            return MediaFetchResult(
                fileName = null, title = meta.title, resolvedUrl = meta.resolvedUrl, error = e.message ?: "封面资源超过大小限制"
            )
        }
        val saved = importImageBytes(imgBytes)
        return if (saved != null) {
            MediaFetchResult(fileName = saved, title = meta.title, resolvedUrl = meta.resolvedUrl)
        } else {
            MediaFetchResult(fileName = null, title = meta.title, resolvedUrl = meta.resolvedUrl, error = "封面图格式不支持")
        }
    }

    internal fun resolveOgImageUrl(pageUrl: URL, rawImgUrl: String): String? {
        val trimmed = rawImgUrl.trim()
        if (trimmed.isEmpty()) return null
        val resolved = try {
            when {
                trimmed.startsWith("//") -> URL("https:$trimmed")
                else -> URL(pageUrl, trimmed)
            }
        } catch (_: Exception) {
            return null
        }
        if (resolved.protocol.equals("https", ignoreCase = true)) return resolved.toString()
        if (resolved.protocol.equals("http", ignoreCase = true)) {
            val upgraded = upgradeTrustedMediaUrl(resolved.toString())
            if (upgraded.startsWith("https://", ignoreCase = true)) return upgraded
        }
        return null
    }

    internal fun matchesDomain(host: String, domain: String): Boolean {
        val h = host.trim().lowercase().trimEnd('.')
        val d = domain.trim().lowercase().trimEnd('.')
        return h == d || h.endsWith(".$d")
    }

    internal fun isTrustedMediaHost(host: String): Boolean {
        val clean = host.trim().lowercase().trimEnd('.')
        if (clean.isEmpty()) return false
        return TRUSTED_MEDIA_UPGRADE_HOSTS.any { matchesDomain(clean, it) }
    }

    internal fun upgradeTrustedMediaUrl(rawUrl: String): String {
        val trimmed = rawUrl.trim()
        if (!trimmed.startsWith("http://", ignoreCase = true)) return trimmed
        val parsed = try { URL(trimmed) } catch (_: Exception) { return trimmed }
        if (!parsed.userInfo.isNullOrEmpty()) return trimmed
        val host = parsed.host?.trim().orEmpty()
        if (!isTrustedMediaHost(host) || (parsed.port != -1 && parsed.port != 80)) return trimmed
        return try {
            val base = URL("https", host, -1, parsed.file).toString()
            val ref = parsed.ref
            if (ref.isNullOrEmpty()) base else "$base#$ref"
        } catch (_: Exception) {
            trimmed
        }
    }

    internal fun extractCanonicalSpotifyUrl(rawUrl: String): String? {
        val parsed = try { URL(rawUrl) } catch (_: Exception) { return null }
        if (!matchesDomain(parsed.host.orEmpty(), "open.spotify.com")) return null
        val m = SPOTIFY_PATH_RE.find(parsed.path.orEmpty()) ?: return null
        return "https://open.spotify.com/${m.groupValues[1].lowercase()}/${m.groupValues[2]}"
    }

    internal fun extractNetEaseMediaId(text: String, allowGenericFallback: Boolean = true): Pair<String, String>? {
        val explicit = NETEASE_EXPLICIT_RE.find(text)
        if (explicit != null) {
            val type = explicit.groupValues[1].lowercase()
            val id = explicit.groupValues[2]
            return type to id
        }
        if (!allowGenericFallback) return null
        val fallback = NETEASE_QUERY_ID_RE.find(text) ?: return null
        val id = fallback.groupValues[1]
        val type = when {
            text.contains("/playlist", ignoreCase = true) -> "playlist"
            text.contains("/album", ignoreCase = true) -> "album"
            text.contains("/program", ignoreCase = true) -> "program"
            text.contains("/djradio", ignoreCase = true) -> "djradio"
            else -> "song"
        }
        return type to id
    }

    internal fun parseNetEaseSongDetailJson(jsonText: String): Pair<String, String?> {
        return try {
            val root = JSONObject(jsonText)
            val song = root.optJSONArray("songs")?.optJSONObject(0) ?: return "" to null
            val title = cleanMediaTitle(song.optString("name", ""), "music.163.com")
            val pic = song.optJSONObject("album")?.optString("picUrl", "")?.trim()?.takeIf { it.isNotEmpty() }
                ?: song.optJSONObject("al")?.optString("picUrl", "")?.trim()?.takeIf { it.isNotEmpty() }
            title to pic
        } catch (_: Exception) {
            "" to null
        }
    }

    internal fun extractQqMusicIds(urlStr: String, html: String): Pair<String, String> {
        val scan = html.take(MAX_META_SCAN_CHARS)
        var mid = QQ_DETAIL_RE.find(urlStr)?.groupValues?.get(1)
            ?.takeIf { !it.all(Char::isDigit) }
            ?: QQ_SONGMID_Q_RE.find(urlStr)?.groupValues?.get(1)
            ?: ""
        var sid = QQ_SONGID_Q_RE.find(urlStr)?.groupValues?.get(1)
            ?: QQ_DETAIL_ID_RE.find(urlStr)?.groupValues?.get(1)
            ?: ""
        if (mid.isEmpty()) {
            mid = QQ_JSON_MID_RE.find(scan)?.groupValues?.get(1)
                ?: QQ_TRACK_INFO_MID_RE.find(scan)?.groupValues?.get(1)
                ?: ""
        }
        if (sid.isEmpty()) {
            sid = QQ_JSON_SID_RE.find(scan)?.groupValues?.get(1) ?: ""
        }
        return mid to sid
    }

    internal fun extractQqAlbumCoverUrl(html: String): String? {
        val scan = html.take(MAX_META_SCAN_CHARS)
        val direct = QQ_DIRECT_COVER_RE.find(scan)?.value
        if (!direct.isNullOrBlank()) return unescapeJsonUrl(direct)
        val albumMid = QQ_ALBUMMID_RE.find(scan)?.groupValues?.get(1)
            ?: QQ_ALBUM_OBJ_MID_RE.find(scan)?.groupValues?.get(1)
            ?: QQ_PMID_RE.find(scan)?.groupValues?.get(1)
        if (!albumMid.isNullOrBlank()) {
            return "https://y.gtimg.cn/music/photo_new/T002R500x500M000$albumMid.jpg"
        }
        return null
    }

    internal fun unescapeJsonUrl(raw: String): String =
        raw.replace("\\/", "/")
            .replace("\\u002F", "/", ignoreCase = true)
            .replace("\\u0026", "&", ignoreCase = true)
            .replace("&amp;", "&")
            .trim()

    internal fun extractCoverImageUrl(html: String, pageHost: String = ""): String? {
        val scan = html.take(MAX_META_SCAN_CHARS)
        for (p in META_IMG_PATTERNS) {
            val url = p.find(scan)?.groupValues?.getOrNull(1)?.let { normalizeExtractedCoverCandidate(it, pageHost) }
            if (!url.isNullOrBlank()) return url
        }
        for (p in JSON_IMG_PATTERNS) {
            val url = p.find(scan)?.groupValues?.getOrNull(1)?.let { normalizeExtractedCoverCandidate(it, pageHost) }
            if (!url.isNullOrBlank()) return url
        }
        return null
    }

    private fun normalizeExtractedCoverCandidate(raw: String, pageHost: String): String? {
        var clean = unescapeJsonUrl(raw)
        if (clean.isEmpty() || ICO_EXT_RE.containsMatchIn(clean)) return null
        if (matchesDomain(pageHost, "bilibili.com") || clean.contains("hdslb.com", ignoreCase = true)) {
            clean = clean.replace(BILI_THUMB_SUFFIX_RE, "")
        }
        return clean
    }

    internal fun decodeHtmlEntities(raw: String): String {
        var s = raw.take(512)
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&#39;", "'")
            .replace("&#x27;", "'", ignoreCase = true)
            .replace("&apos;", "'")
            .replace("&nbsp;", " ")
        s = DEC_ENTITY_RE.replace(s) { m ->
            val cp = m.groupValues[1].toIntOrNull()
            if (cp != null && cp in 32..0x10FFFF) String(Character.toChars(cp)) else m.value
        }
        s = HEX_ENTITY_RE.replace(s) { m ->
            val cp = m.groupValues[1].toIntOrNull(16)
            if (cp != null && cp in 32..0x10FFFF) String(Character.toChars(cp)) else m.value
        }
        // Decode &amp; LAST to avoid double-unescaping sequences like `&amp;lt;`
        return s.replace("&amp;", "&")
    }

    internal fun cleanMediaTitle(rawTitle: String, host: String = ""): String {
        var t = decodeHtmlEntities(rawTitle)
            .replace("\u200E", "")
            .replace("\u200F", "")
            .replace(WHITESPACE_RE, " ")
            .trim()
        if (t.isEmpty()) return ""
        val h = host.lowercase()
        if (matchesDomain(h, "open.spotify.com") || matchesDomain(h, "spotify.link") || matchesDomain(h, "spoti.fi")) {
            t = t.replace(SPOTIFY_BY_RE, "").replace(SPOTIFY_TAIL_RE, "")
        } else if (matchesDomain(h, "music.163.com") || matchesDomain(h, "163cn.tv")) {
            t = t.replace(NETEASE_KIND_TAIL_RE, "").replace(NETEASE_TAIL_RE, "")
        } else if (matchesDomain(h, "y.qq.com")) {
            t = t.replace(QQ_TAIL_RE, "")
        } else if (matchesDomain(h, "bilibili.com") || matchesDomain(h, "b23.tv")) {
            t = t.replace(BILI_FULL_TAIL_RE, "").replace(BILI_TAIL_RE, "")
        } else if (matchesDomain(h, "music.apple.com")) {
            t = t.replace(APPLE_BY_RE, "").replace(APPLE_TAIL_RE, "")
        } else if (matchesDomain(h, "youtube.com") || matchesDomain(h, "youtu.be")) {
            t = t.replace(YT_TAIL_RE, "")
        }
        if (!matchesDomain(h, "bilibili.com") && !matchesDomain(h, "b23.tv")) {
            val strippedOst = t.replace(OST_PAREN_TAIL_RE, "").trim()
            if (strippedOst.isNotEmpty()) t = strippedOst
        }
        t = t.trim()
        if (t.lowercase() in GENERIC_TITLES) return ""
        return t.take(48)
    }

    internal fun extractPageTitle(html: String, pageHost: String = ""): String {
        val scan = html.take(MAX_META_SCAN_CHARS)
        for (p in META_TITLE_PATTERNS) {
            val raw = p.find(scan)?.groupValues?.getOrNull(1)?.trim()
            if (!raw.isNullOrBlank()) {
                val cleaned = cleanMediaTitle(raw, pageHost)
                if (cleaned.isNotEmpty()) return cleaned
            }
        }
        return ""
    }
}
