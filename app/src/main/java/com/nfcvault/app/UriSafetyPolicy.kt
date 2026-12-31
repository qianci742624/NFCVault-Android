package com.nfcvault.app

/**
 * Single authoritative URI safety policy (strict scheme allowlist) shared by
 * NdefCodec, LocalTriggerEngine, and AutomationEngine.
 */
object UriSafetyPolicy {

    val ALLOWED_SCHEMES: Set<String> = setOf(
        // Web & standard communication
        "https",
        "http",
        "tel",
        "sms",
        "smsto",
        "mailto",
        "geo",
        // Payments, transit & China ecosystem deep links
        "alipays",
        "alipay",
        "weixin",
        "wechat",
        "mqqapi",
        "taobao",
        "zhihu",
        "xhsdiscover",
        // Media & music
        "orpheus",
        "spotify",
        "qqmusic",
        "bilibili",
        "youtube",
        // Navigation & maps
        "androidamap",
        "baidumap",
        "qqmap",
        "maps",
        // Smart home & shortcuts
        "shortcuts",
        "homeassistant",
        "mihome",
        // Messaging & global apps
        "tg",
        "whatsapp",
        "discord",
        // Crypto payment URIs
        "bitcoin",
        "ethereum",
        "lightning",
        // Internal app / NFC external type
        "nfcvault",
        "vnd.android.nfc",
    )

    private val AUTOMATION_INTERNAL_EXCLUDED: Set<String> = setOf(
        "nfcvault",
        "vnd.android.nfc",
    )

    private val CJK_PATH_FRIENDLY_DOMAINS: Set<String> = setOf(
        "wikipedia.org",
        "baidu.com",
        "google.com",
        "bing.com",
        "duckduckgo.com",
        "zhihu.com",
        "bilibili.com",
        "amap.com",
        "wolframalpha.com",
        "amazon.com",
        "taobao.com",
        "jd.com",
        "github.com",
    )

    private val HOST_PORT_REGEX = Regex(
        """^(?:localhost|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+):\d{1,5}(?:[/?#].*)?$""",
        RegexOption.IGNORE_CASE
    )
    private val BARE_DOMAIN_REGEX = Regex(
        """^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?:[/?#][^\s"'<>\u4E00-\u9FFF\u3000-\u303F\uFF00-\uFFEF]*)?$""",
        RegexOption.IGNORE_CASE
    )
    private val RFC3986_SCHEME_REGEX = Regex("^([a-zA-Z][a-zA-Z0-9+.-]*):")
    private val EMBEDDED_HTTP_URL_REGEX = Regex(
        """https?://[^\s"'<>\u4E00-\u9FFF\u3000-\u303F\uFF00-\uFFEF]+""",
        RegexOption.IGNORE_CASE
    )
    private val CJK_OR_FULLWIDTH_REGEX = Regex("""[\u4E00-\u9FFF\u3000-\u303F\uFF00-\uFFEF]""")
    private val URL_HOST_REGEX = Regex("""^https?://([^/?#:\s]+)""", RegexOption.IGNORE_CASE)
    private val TRAILING_SENTENCE_PUNCT = charArrayOf(')', ']', '}', '。', '，', ',', ';', '！', '!', '.', '？', '?', '）', '】', '」', '》')

    fun isSchemeAllowed(scheme: String, allowInternal: Boolean = true): Boolean {
        val lower = scheme.lowercase()
        if (lower !in ALLOWED_SCHEMES) return false
        if (!allowInternal && lower in AUTOMATION_INTERNAL_EXCLUDED) return false
        return true
    }

    fun extractScheme(uri: String): String? =
        RFC3986_SCHEME_REGEX.find(uri)?.groupValues?.get(1)?.lowercase()

    private fun isCjkPathFriendlyUrl(url: String): Boolean {
        val firstCjk = CJK_OR_FULLWIDTH_REGEX.find(url) ?: return true
        val idx = firstCjk.range.first
        // If CJK begins directly after a URL path/query delimiter (e.g. /指南, ?wd=蓝牙, #章节), keep full URL
        if (idx > 0 && url[idx - 1] in charArrayOf('/', '=', '&', '?', '#', ',', '-', '_', '~', '+', '%')) {
            return true
        }
        // Known wiki / search / map / docs sites commonly have mixed ASCII+CJK path segments (e.g. /wiki/NFC标签)
        val host = URL_HOST_REGEX.find(url)?.groupValues?.get(1)?.lowercase()?.trimEnd('.').orEmpty()
        if (host.isNotEmpty() && CJK_PATH_FRIENDLY_DOMAINS.any { d -> host == d || host.endsWith(".$d") }) {
            return true
        }
        return false
    }

    /**
     * Normalizes a user/card URI for NDEF encoding or automation open_url using strict allowlist validation.
     * Throws IllegalArgumentException if empty or scheme is not in the allowlist.
     */
    private fun containsControlChar(s: String): Boolean =
        s.any { ch -> ch.code <= 0x1F || ch.code == 0x7F }

    fun normalizeAllowedUri(rawUri: String, allowInternal: Boolean = true): String {
        val trimmed = rawUri.trim()
        require(trimmed.isNotEmpty()) { "URI 不能为空" }
        require(!containsControlChar(trimmed)) { "URI 包含非法控制字符" }
        require(!trimmed.startsWith("//")) { "不允许协议相对路径 URI" }
        if (HOST_PORT_REGEX.matches(trimmed)) {
            return "https://$trimmed"
        }
        val scheme = extractScheme(trimmed)
        if (scheme != null) {
            if (!isSchemeAllowed(scheme, allowInternal = allowInternal)) {
                throw IllegalArgumentException("不允许的 URI 协议：$scheme:")
            }
            return trimmed
        }
        return "https://$trimmed"
    }

    /**
     * Extracts and strictly validates a trigger URI from a direct URI, bare host/domain,
     * or mixed Chinese/English share prose (preserving legitimate CJK path/query URLs while
     * stopping cleanly before trailing Chinese prose in share text).
     */
    fun extractAndValidateTriggerUri(raw: String, allowInternal: Boolean = true): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || containsControlChar(trimmed) || trimmed.startsWith("//")) return null
        val hasWhitespace = trimmed.any { it.isWhitespace() }
        val candidate = when {
            !hasWhitespace && HOST_PORT_REGEX.matches(trimmed) -> "https://$trimmed"
            !hasWhitespace && Regex("""^https?://.+""", RegexOption.IGNORE_CASE).matches(trimmed) -> {
                if (!CJK_OR_FULLWIDTH_REGEX.containsMatchIn(trimmed)) {
                    trimmed
                } else if (isCjkPathFriendlyUrl(trimmed)) {
                    trimmed.trimEnd(*TRAILING_SENTENCE_PUNCT)
                } else {
                    EMBEDDED_HTTP_URL_REGEX.find(trimmed)?.value
                        ?.trimEnd(*TRAILING_SENTENCE_PUNCT)
                        ?: return null
                }
            }
            !hasWhitespace && Regex("""^[a-zA-Z][a-zA-Z0-9+.-]*:.+""").matches(trimmed) -> trimmed
            !hasWhitespace && BARE_DOMAIN_REGEX.matches(trimmed) -> "https://$trimmed"
            else -> {
                val embedded = EMBEDDED_HTTP_URL_REGEX.find(trimmed)?.value ?: return null
                embedded.trimEnd(*TRAILING_SENTENCE_PUNCT)
            }
        }
        val scheme = extractScheme(candidate) ?: return null
        if (!isSchemeAllowed(scheme, allowInternal = allowInternal)) return null
        return candidate
    }

    /**
     * Validates an embedded non-HTTP(S) app scheme parameter (e.g. WeChat/Alipay redirect scheme).
     */
    fun validateEmbeddedAppScheme(rawSchemeParam: String?): String? {
        val candidate = rawSchemeParam?.trim().orEmpty()
        if (candidate.isEmpty() || containsControlChar(candidate)) return null
        val scheme = extractScheme(candidate) ?: return null
        if (scheme == "http" || scheme == "https" || !isSchemeAllowed(scheme, allowInternal = false)) {
            return null
        }
        return candidate
    }
}
