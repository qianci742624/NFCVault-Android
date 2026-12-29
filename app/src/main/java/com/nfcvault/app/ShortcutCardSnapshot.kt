package com.nfcvault.app

import org.json.JSONArray
import org.json.JSONObject

internal fun computeShortcutCardDigest(card: JSONObject): String {
    val canonical = JSONArray(
        listOf(
            card.optString("id", "").trim(),
            card.optString("kind", "").trim(),
            card.optString("name", "").trim(),
            card.optString("ndefBase64", "").trim(),
            card.optString("payloadText", ""),
            card.optString("summary", "").trim(),
            card.optString("wifiPass", ""),
            card.optString("uid", "").trim(),
        )
    ).toString()
    val digest = java.security.MessageDigest.getInstance("SHA-256")
        .digest(canonical.toByteArray(Charsets.UTF_8))
    return digest.joinToString("") { "%02x".format(it.toInt() and 0xFF) }
}

internal fun verifyShortcutCardSnapshot(
    cardsJson: String,
    cardId: String,
    expectedDigest: String,
): String? {
    if (expectedDigest.isBlank()) return "确认快照无效，请重新触发确认"
    val arr = try {
        JSONArray(cardsJson)
    } catch (_: Exception) {
        return "卡库读取异常，已中止执行"
    }
    for (i in 0 until arr.length()) {
        val c = arr.optJSONObject(i) ?: continue
        if (c.optString("id") == cardId) {
            val liveDigest = computeShortcutCardDigest(c)
            if (liveDigest != expectedDigest) {
                return "卡片内容在确认期间已变更，已中止执行，请重新确认"
            }
            return null
        }
    }
    return "该卡片已被删除，已中止执行"
}
