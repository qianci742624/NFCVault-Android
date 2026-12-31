package com.nfcvault.app

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.nfc.NdefMessage
import android.nfc.NdefRecord
import android.nfc.NfcAdapter
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import java.net.URLDecoder

/**
 * Lightweight zero-chrome Level-1 NDEF_DISCOVERED trampoline strictly scoped to
 * `tel:`, `sms:`, and `smsto:` URIs so Android/ColorOS devices jump directly to
 * the system Dialer (ACTION_DIAL) or Messages compose screen (ACTION_SENDTO + sms_body)
 * instead of falling through to TECH_DISCOVERED payment/bank choosers.
 *
 * Security invariants:
 * - Only handles [NfcAdapter.ACTION_NDEF_DISCOVERED].
 * - Stateless public forwarder: never reads saved card storage or bypasses [AppLockManager].
 * - Never auto-dials or auto-sends SMS; always hands off to system dial/compose UI.
 */
class NdefDirectTriggerActivity : AppCompatActivity() {

    internal data class DirectCommSpec(
        val action: String, // ACTION_DIAL_SPEC or ACTION_SMS_SPEC
        val number: String,
        val smsBody: String,
    )

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (intent?.action != NfcAdapter.ACTION_NDEF_DISCOVERED) {
            finishCleanly()
            return
        }
        val rawUri = extractRawCommUri(intent)
        val spec = parseDirectCommUri(rawUri)
        if (spec == null) {
            finishCleanly()
            return
        }
        val ok = launchDirectComm(this, spec)
        if (!ok) {
            val label = if (spec.action == ACTION_DIAL_SPEC) "系统拨号" else "系统短信"
            Toast.makeText(applicationContext, "未找到可用的${label}应用", Toast.LENGTH_SHORT).show()
        }
        finishCleanly()
    }

    private fun extractRawCommUri(src: Intent): String? {
        src.dataString?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        val rawMsgs = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            src.getParcelableArrayExtra(NfcAdapter.EXTRA_NDEF_MESSAGES, NdefMessage::class.java)
        } else {
            @Suppress("DEPRECATION")
            src.getParcelableArrayExtra(NfcAdapter.EXTRA_NDEF_MESSAGES)
        }
        val firstMsg = rawMsgs?.firstOrNull() as? NdefMessage ?: return null
        for (rec in firstMsg.records) {
            val isUriRecord =
                (rec.tnf == NdefRecord.TNF_WELL_KNOWN && rec.type.contentEquals(NdefRecord.RTD_URI)) ||
                rec.tnf == NdefRecord.TNF_ABSOLUTE_URI
            if (isUriRecord) {
                val u = rec.toUri()?.toString()?.trim()
                if (!u.isNullOrEmpty()) return u
            }
        }
        return null
    }

    private fun finishCleanly() {
        finish()
        @Suppress("DEPRECATION")
        overridePendingTransition(0, 0)
    }

    companion object {
        internal const val ACTION_DIAL_SPEC = "dial"
        internal const val ACTION_SMS_SPEC = "sms"
        private const val MAX_RAW_URI_CHARS = 2048
        private const val MAX_PHONE_CHARS = 32
        private const val MAX_SMS_BODY_CHARS = 1000
        private val PHONE_ALLOWED_REGEX = Regex("^[0-9+*#().,;\\-]+$")
        private val HAS_DIGIT_REGEX = Regex("[0-9]")

        private fun percentDecodePreservingPlus(raw: String): String? = try {
            URLDecoder.decode(raw.replace("+", "%2B"), "UTF-8")
        } catch (_: Exception) {
            null
        }

        private fun sanitizePhone(raw: String): String? {
            val decoded = percentDecodePreservingPlus(raw) ?: return null
            val cleaned = decoded.replace(Regex("[\\s\\u00A0]+"), "")
            if (cleaned.isEmpty() || cleaned.length > MAX_PHONE_CHARS) return null
            if (!PHONE_ALLOWED_REGEX.matches(cleaned) || !HAS_DIGIT_REGEX.containsMatchIn(cleaned)) return null
            return cleaned
        }

        internal fun parseDirectCommUri(rawUri: String?): DirectCommSpec? {
            val trimmed = rawUri?.trim().orEmpty()
            if (trimmed.isEmpty() || trimmed.length > MAX_RAW_URI_CHARS) return null
            if (trimmed.any { it == '\r' || it == '\n' || it == '\u0000' }) return null

            val colon = trimmed.indexOf(':')
            if (colon <= 0) return null
            val scheme = trimmed.substring(0, colon).lowercase()
            val ssp = trimmed.substring(colon + 1)

            if (scheme == "tel") {
                val numPart = ssp.substringBefore('?').substringBefore('#')
                val phone = sanitizePhone(numPart) ?: return null
                return DirectCommSpec(ACTION_DIAL_SPEC, phone, "")
            }

            if (scheme == "sms" || scheme == "smsto") {
                val noFrag = ssp.substringBefore('#')
                val qIdx = noFrag.indexOf('?')
                val semiBodyIdx = if (qIdx < 0) noFrag.indexOf(";body=", ignoreCase = true) else -1
                val targetPart = when {
                    qIdx >= 0 -> noFrag.substring(0, qIdx)
                    semiBodyIdx >= 0 -> noFrag.substring(0, semiBodyIdx)
                    else -> noFrag
                }
                val queryPart = when {
                    qIdx >= 0 -> noFrag.substring(qIdx + 1)
                    semiBodyIdx >= 0 -> noFrag.substring(semiBodyIdx + 1)
                    else -> ""
                }

                var rawNum = targetPart
                var rawBody = ""
                if (qIdx < 0 && semiBodyIdx < 0 && scheme == "smsto" && targetPart.contains(':')) {
                    val bodyColon = targetPart.indexOf(':')
                    rawNum = targetPart.substring(0, bodyColon)
                    rawBody = targetPart.substring(bodyColon + 1)
                } else if (queryPart.isNotEmpty()) {
                    for (pair in queryPart.split('&', ';')) {
                        val eq = pair.indexOf('=')
                        if (eq <= 0) continue
                        val k = pair.substring(0, eq).lowercase()
                        if (k == "body") {
                            rawBody = pair.substring(eq + 1)
                            break
                        }
                    }
                }

                val phone = if (rawNum.trim().isEmpty()) {
                    ""
                } else {
                    sanitizePhone(rawNum) ?: return null
                }
                val decodedBody = if (rawBody.isEmpty()) {
                    ""
                } else {
                    val dec = percentDecodePreservingPlus(rawBody) ?: return null
                    dec.replace("\u0000", "").take(MAX_SMS_BODY_CHARS)
                }
                if (phone.isEmpty() && decodedBody.isEmpty()) return null
                return DirectCommSpec(ACTION_SMS_SPEC, phone, decodedBody)
            }

            return null
        }

        internal fun launchDirectComm(context: Context, spec: DirectCommSpec): Boolean {
            val needsNewTask = context !is Activity
            if (spec.action == ACTION_DIAL_SPEC) {
                val dialIntent = Intent(Intent.ACTION_DIAL, Uri.fromParts("tel", spec.number, null)).apply {
                    if (needsNewTask) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                return tryStart(context, dialIntent)
            }
            if (spec.action == ACTION_SMS_SPEC) {
                val encodedNum = Uri.encode(spec.number, "+,;")
                val sendTo = Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:$encodedNum")).apply {
                    if (spec.smsBody.isNotEmpty()) putExtra("sms_body", spec.smsBody)
                    if (needsNewTask) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                if (tryStart(context, sendTo)) return true

                val fallback = Intent(Intent.ACTION_VIEW, Uri.parse("sms:$encodedNum")).apply {
                    if (spec.smsBody.isNotEmpty()) putExtra("sms_body", spec.smsBody)
                    if (needsNewTask) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                return tryStart(context, fallback)
            }
            return false
        }

        private fun tryStart(context: Context, intent: Intent): Boolean = try {
            context.startActivity(intent)
            true
        } catch (_: Exception) {
            false
        }
    }
}
