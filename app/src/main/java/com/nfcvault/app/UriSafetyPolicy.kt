package com.nfcvault.app

/**
 * Single authoritative URI safety policy (strict scheme allowlist) shared by
 * NdefCodec, LocalTriggerEngine, and AutomationEngine.
 */
object UriSafetyPolicy {

    val ALLOWED_SCHEMES: Set<String> = setOf(
        "https",
        "http",
        "tel",
        "sms",
        "mailto",
        "geo",
        "alipays",
        "weixin",
        "orpheus",
        "spotify",
        "qqmusic",
        "bilibili",
        "androidamap",
        "baidumap",
        "bitcoin",
        "ethereum",
        "lightning",
        "shortcuts",
        "nfcvault",
        "vnd.android.nfc",
    )

    private val AUTOMATION_INTERNAL_EXCLUDED: Set<String> = setOf(
        "nfcvault",
        "vnd.android.nfc",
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

    fun isSchemeAllowed(scheme: String, allowInternal: Boolean = true): Boolean {
        val lower = scheme.lowercase()
        if (lower !in ALLOWED_SCHEMES) return false
        if (!allowInternal && lower in AUTOMATION_INTERNAL_EXCLUDED) return false
        return true
    }

    fun extractScheme(uri: String): String? =
        RFC3986_SCHEME_REGEX.find(uri)?.groupValues?.get(1)?.lowercase()

    /**
     * Normalizes a user/card URI for NDEF encoding or automation open_url using strict allowlist validation.
     * Throws IllegalArgumentException if empty or scheme is not in the allowlist.
     */
    fun normalizeAllowedUri(rawUri: String, allowInternal: Boolean = true): String {
        val trimmed = rawUri.trim()
        require(trimmed.isNotEmpty()) { "URI 不能为空" }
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
     * or mixed Chinese/English share prose (stopping cleanly before CJK characters).
     */
    fun extractAndValidateTriggerUri(raw: String, allowInternal: Boolean = true): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        val hasWhitespace = trimmed.any { it.isWhitespace() }
        val candidate = when {
            !hasWhitespace && HOST_PORT_REGEX.matches(trimmed) -> "https://$trimmed"
            !hasWhitespace && Regex("""^https?://.+""", RegexOption.IGNORE_CASE).matches(trimmed) -> {
                if (CJK_OR_FULLWIDTH_REGEX.containsMatchIn(trimmed)) {
                    EMBEDDED_HTTP_URL_REGEX.find(trimmed)?.value
                        ?.trimEnd(')', ']', '}', '。', '，', ',', ';', '！', '!', '.')
                        ?: return null
                } else {
                    trimmed
                }
            }
            !hasWhitespace && Regex("""^[a-zA-Z][a-zA-Z0-9+.-]*:.+""").matches(trimmed) -> trimmed
            !hasWhitespace && BARE_DOMAIN_REGEX.matches(trimmed) -> "https://$trimmed"
            else -> {
                val embedded = EMBEDDED_HTTP_URL_REGEX.find(trimmed)?.value ?: return null
                embedded.trimEnd(')', ']', '}', '。', '，', ',', ';', '！', '!', '.')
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
        if (candidate.isEmpty()) return null
        val scheme = extractScheme(candidate) ?: return null
        if (scheme == "http" || scheme == "https" || !isSchemeAllowed(scheme, allowInternal = false)) {
            return null
        }
        return candidate
    }
}
