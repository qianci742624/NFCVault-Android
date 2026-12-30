package com.nfcvault.app

import org.json.JSONObject

/**
 * Shared strict hex parsing, formatting, and structured engine-error helpers
 * used across NFC hardware engines, NDEF/HCE codecs, and UID utilities.
 */
object HexUtils {

    private val STRICT_HEX_INPUT_REGEX = Regex("^[0-9A-Fa-f :-]+$")
    private val INVALID_SEP_REGEX = Regex("[:-]{2,}|[:-] +| +[:-]")
    private val HEX_SEP_REGEX = Regex("[ :-]")

    fun parseStrictHex(input: String): String? {
        val trimmed = input.trim()
        if (trimmed.isEmpty() || !STRICT_HEX_INPUT_REGEX.matches(trimmed)) return null
        if (trimmed.first() in ":-" || trimmed.last() in ":-" || INVALID_SEP_REGEX.containsMatchIn(trimmed)) {
            return null
        }
        val clean = trimmed.replace(HEX_SEP_REGEX, "").uppercase()
        return if (clean.isNotEmpty() && clean.length % 2 == 0) clean else null
    }

    fun hexToBytesOrNull(input: String): ByteArray? {
        val clean = parseStrictHex(input) ?: return null
        return ByteArray(clean.length / 2) { i ->
            clean.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
    }

    fun hexToBytes(hex: String): ByteArray {
        val clean = hex.replace(Regex("[^0-9A-Fa-f]"), "")
        if (clean.length < 2) return ByteArray(0)
        val len = clean.length / 2
        return ByteArray(len) { i ->
            clean.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
    }

    fun parseFixedHex(input: String, expectedByteLength: Int): ByteArray? {
        val bytes = hexToBytesOrNull(input) ?: return null
        return if (bytes.size == expectedByteLength) bytes else null
    }

    fun bytesToHex(bytes: ByteArray, sep: String = ":"): String {
        if (bytes.isEmpty()) return ""
        val sb = StringBuilder(bytes.size * (2 + sep.length))
        for (i in bytes.indices) {
            if (i > 0 && sep.isNotEmpty()) sb.append(sep)
            sb.append(String.format("%02X", bytes[i]))
        }
        return sb.toString()
    }

    fun failJson(message: String): JSONObject = JSONObject().apply {
        put("ok", false)
        put("message", message)
    }
}
