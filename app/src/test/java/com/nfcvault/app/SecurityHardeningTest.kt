package com.nfcvault.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.URL

class SecurityHardeningTest {

    @Test
    fun backupDeduplicatesIdenticalFingerprintWithinSameBackup() {
        val existing = JSONArray().put(
            JSONObject()
                .put("id", "c_existing")
                .put("name", "Existing Card")
                .put("uid", "04:AA:BB:CC")
                .put("ndefBase64", "AAAA")
        )
        val backup = JSONArray()
            .put(
                JSONObject()
                    .put("id", "c_dup_1")
                    .put("name", "Office Badge")
                    .put("uid", "04:11:22:33")
                    .put("ndefBase64", "BBBB")
            )
            .put(
                JSONObject()
                    .put("id", "c_dup_2")
                    .put("name", "Office Badge")
                    .put("uid", "04:11:22:33")
                    .put("ndefBase64", "BBBB")
            )
            .put(
                JSONObject()
                    .put("id", "c_unique")
                    .put("name", "Home WiFi")
                    .put("uid", "")
                    .put("ndefBase64", "CCCC")
            )

        val res = VaultArchive.filterNewBackupCards(existing, backup)
        assertEquals(2, res.add.length())
        assertEquals(1, res.skip)
        assertEquals("c_dup_1", res.add.getJSONObject(0).getString("id"))
        assertEquals("c_unique", res.add.getJSONObject(1).getString("id"))
    }

    @Test
    fun readBoundedExactlyAcceptsUpToLimitAndRejectsOversizedWithoutPartialReturn() {
        val exact = ByteArray(1024) { (it and 0xFF).toByte() }
        val okBytes = CardImageStore.readBoundedExactly(ByteArrayInputStream(exact), 1024)
        assertArrayEquals(exact, okBytes)

        val oversized = ByteArray(1025) { 0x41 }
        try {
            CardImageStore.readBoundedExactly(ByteArrayInputStream(oversized), 1024)
            fail("Expected OversizedPayloadException when stream exceeds maxBytes")
        } catch (expected: CardImageStore.Companion.OversizedPayloadException) {
            assertTrue(expected.message?.isNotBlank() == true)
        }
    }

    @Test
    fun ssrfBlocksPrivateAndRebindingAddressesAndPinsValidatedIp() {
        val blockedIps = listOf(
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.5",
            "192.168.1.10",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "::1",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
        )
        for (ip in blockedIps) {
            val addr = InetAddress.getByName(ip)
            assertTrue("Expected $ip to be blocked", CardImageStore.isBlockedNetworkAddress(addr))
        }

        // IPv4-mapped IPv6 loopback (construct raw 16 bytes so InetAddress keeps Inet6Address)
        val mappedLoopback = InetAddress.getByAddress(
            byteArrayOf(
                0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
                0xFF.toByte(), 0xFF.toByte(),
                127, 0, 0, 1
            )
        )
        assertTrue(CardImageStore.isBlockedNetworkAddress(mappedLoopback))

        val publicAddr = InetAddress.getByAddress("rebind.example", byteArrayOf(93.toByte(), 184.toByte(), 216.toByte(), 34))
        assertFalse(CardImageStore.isBlockedNetworkAddress(publicAddr))

        // First resolution returns public IP; simulated DNS rebinding returns private IP on subsequent call
        var lookups = 0
        val rebindingResolver: (String) -> Array<InetAddress> = {
            lookups += 1
            if (lookups == 1) {
                arrayOf(publicAddr)
            } else {
                arrayOf(InetAddress.getByAddress("rebind.example", byteArrayOf(127, 0, 0, 1)))
            }
        }

        val target = CardImageStore.resolveSafeTarget("https://rebind.example/cover.jpg", rebindingResolver)
        assertNotNull(target)
        val pinnedUrl = CardImageStore.buildPinnedUrl(target!!.url, target.addresses.first())
        assertEquals("93.184.216.34", pinnedUrl.host)
        assertEquals("/cover.jpg", pinnedUrl.file)

        // Even if DNS rebinds on second lookup, pinnedUrl already targets literal IP (no DNS lookup)
        // and a redirect / second hop resolution against rebindingResolver is rejected:
        assertNull(CardImageStore.resolveSafeTarget("https://rebind.example/redirected.jpg", rebindingResolver))

        // Non-HTTPS, userInfo, and non-443 ports must be rejected
        assertNull(CardImageStore.resolveSafeTarget("http://example.com/a.jpg") { arrayOf(publicAddr) })
        assertNull(CardImageStore.resolveSafeTarget("https://user@example.com/a.jpg") { arrayOf(publicAddr) })
        assertNull(CardImageStore.resolveSafeTarget("https://example.com:8443/a.jpg") { arrayOf(publicAddr) })

        // Defense-in-depth: even if openPinnedHttpsConnection were given a blocked IP directly,
        // the underlying PinnedHostSSLSocket must throw SecurityException before TLS handshake/HTTP I/O
        val loopback = InetAddress.getByName("127.0.0.1")
        val conn = CardImageStore.openPinnedHttpsConnection(target, loopback)
        try {
            conn.sslSocketFactory.createSocket("rebind.example", 443)
            fail("Expected SecurityException for loopback socket connection")
        } catch (_: SecurityException) {
            // expected
        } catch (_: java.io.IOException) {
            // If connect(127.0.0.1:443) refused before wrapConnected, ensure createSocket(InetAddress, 443) blocks first:
            try {
                conn.sslSocketFactory.createSocket(loopback, 443)
                fail("Expected SecurityException for loopback InetAddress")
            } catch (_: SecurityException) {
                // expected
            }
        } finally {
            conn.disconnect()
        }
    }

    @Test
    fun automationDescribeStepShowsFullUrlsAndBroadcastPayloadsWithoutTruncation() {
        val longUrl = "https://example.com/very/long/path/with/many/query/parameters?token=abcdef1234567890&action=confirm_transfer"
        val urlStep = JSONObject().put("type", "open_url").put("value1", longUrl)
        val urlDesc = AutomationEngine.describeStep(urlStep)
        assertTrue(urlDesc.contains(longUrl))
        assertFalse(urlDesc.contains("…"))

        val bcastStep = JSONObject()
            .put("type", "broadcast")
            .put("value1", "com.example.ACTION_TRIGGER")
            .put("value2", "secret_cmd=unlock_door")
        val bcastDesc = AutomationEngine.describeStep(bcastStep)
        assertTrue(bcastDesc.contains("com.example.ACTION_TRIGGER"))
        assertTrue(bcastDesc.contains("secret_cmd=unlock_door"))
    }

    @Test
    fun backupFingerprintKeepsDistinctPayloadsAndAutoStepsWithSameName() {
        val existing = JSONArray()
        val backup = JSONArray()
            // Same empty uid/ndef and same name, different payloadText -> both MUST be kept
            .put(
                JSONObject()
                    .put("id", "c_text_1")
                    .put("name", "Same Name")
                    .put("kind", "text")
                    .put("uid", "")
                    .put("ndefBase64", "")
                    .put("payloadText", "Alpha payload")
            )
            .put(
                JSONObject()
                    .put("id", "c_text_2")
                    .put("name", "Same Name")
                    .put("kind", "text")
                    .put("uid", "")
                    .put("ndefBase64", "")
                    .put("payloadText", "Beta payload")
            )
            // Same empty uid/ndef and same name, kind=auto, different autoSteps -> both MUST be kept
            .put(
                JSONObject()
                    .put("id", "c_auto_1")
                    .put("name", "Same Name")
                    .put("kind", "auto")
                    .put("uid", "")
                    .put("ndefBase64", "")
                    .put("autoSteps", JSONArray().put(JSONObject().put("type", "toast").put("value1", "Hello")))
            )
            .put(
                JSONObject()
                    .put("id", "c_auto_2")
                    .put("name", "Same Name")
                    .put("kind", "auto")
                    .put("uid", "")
                    .put("ndefBase64", "")
                    .put("autoSteps", JSONArray().put(JSONObject().put("type", "toast").put("value1", "World")))
            )
            // Same Wi-Fi SSID & name, different wifiPass -> both MUST be kept
            .put(
                JSONObject()
                    .put("id", "c_wifi_1")
                    .put("name", "Guest WiFi")
                    .put("kind", "wifi")
                    .put("uid", "")
                    .put("ndefBase64", "")
                    .put("payloadText", "Studio")
                    .put("wifiPass", "pass1111")
            )
            .put(
                JSONObject()
                    .put("id", "c_wifi_2")
                    .put("name", "Guest WiFi")
                    .put("kind", "wifi")
                    .put("uid", "")
                    .put("ndefBase64", "")
                    .put("payloadText", "Studio")
                    .put("wifiPass", "pass2222")
            )
            // Same physical UID (different formatting) & NDEF, different name -> deduplicated to 1
            .put(
                JSONObject()
                    .put("id", "c_uid_1")
                    .put("name", "Front Gate")
                    .put("uid", "04:aa:bb:cc")
                    .put("ndefBase64", "ZZZZ")
            )
            .put(
                JSONObject()
                    .put("id", "c_uid_2")
                    .put("name", "Front Gate Copy")
                    .put("uid", "04AABBCC")
                    .put("ndefBase64", "ZZZZ")
            )
            // Truly empty placeholders with distinct names -> both MUST be kept
            .put(
                JSONObject()
                    .put("id", "c_empty_1")
                    .put("name", "Placeholder A")
            )
            .put(
                JSONObject()
                    .put("id", "c_empty_2")
                    .put("name", "Placeholder B")
            )

        val res = VaultArchive.filterNewBackupCards(existing, backup)
        assertEquals(9, res.add.length())
        assertEquals(1, res.skip)
        val keptIds = (0 until res.add.length()).map { res.add.getJSONObject(it).getString("id") }.toSet()
        assertTrue(keptIds.contains("c_text_1"))
        assertTrue(keptIds.contains("c_text_2"))
        assertTrue(keptIds.contains("c_auto_1"))
        assertTrue(keptIds.contains("c_auto_2"))
        assertTrue(keptIds.contains("c_wifi_1"))
        assertTrue(keptIds.contains("c_wifi_2"))
        assertTrue(keptIds.contains("c_uid_1"))
        assertFalse(keptIds.contains("c_uid_2"))
        assertTrue(keptIds.contains("c_empty_1"))
        assertTrue(keptIds.contains("c_empty_2"))
    }

    @Test
    fun appLockGateCoversDisabledColdStartTimeoutActiveAndSafeDeactivation() {
        val timeout = AppLockManager.LOCK_TIMEOUT_MS
        // Disabled: never lock
        assertFalse(AppLockManager.evaluateNeedsUnlock(enabled = false, unlockedOnce = false, backgroundSinceMs = 0L, nowMs = 1_000L))
        // Enabled + process cold start: must authenticate
        assertTrue(AppLockManager.evaluateNeedsUnlock(enabled = true, unlockedOnce = false, backgroundSinceMs = 0L, nowMs = 1_000L))
        // Enabled + unlocked active session (no backgrounding yet): allow
        assertFalse(AppLockManager.evaluateNeedsUnlock(enabled = true, unlockedOnce = true, backgroundSinceMs = 0L, nowMs = 1_000L))
        // Enabled + backgrounded below timeout: allow
        assertFalse(AppLockManager.evaluateNeedsUnlock(enabled = true, unlockedOnce = true, backgroundSinceMs = 1_000L, nowMs = 1_000L + timeout - 1L))
        // Enabled + backgrounded at/beyond timeout: must authenticate
        assertTrue(AppLockManager.evaluateNeedsUnlock(enabled = true, unlockedOnce = true, backgroundSinceMs = 1_000L, nowMs = 1_000L + timeout))
        // Safe deactivation (stop active HCE): allowed even on cold start or after timeout
        assertFalse(AppLockManager.evaluateNeedsUnlock(enabled = true, unlockedOnce = false, backgroundSinceMs = 0L, nowMs = 1_000L, isSafeDeactivation = true))
        assertFalse(AppLockManager.evaluateNeedsUnlock(enabled = true, unlockedOnce = true, backgroundSinceMs = 1_000L, nowMs = 1_000L + timeout + 5_000L, isSafeDeactivation = true))
    }
}
