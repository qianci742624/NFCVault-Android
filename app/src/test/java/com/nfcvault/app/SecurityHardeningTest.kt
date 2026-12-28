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
import com.sun.net.httpserver.HttpServer
import java.io.File
import java.net.InetSocketAddress
import java.nio.file.Files
import javax.crypto.KeyGenerator
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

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

    @Test
    fun webDavBlocksCrossOriginRedirectAndNeverLeaksAuthorization() {
        // Pure HTTPS policy checks
        val originHttps = URL("https://dav.example.com/vault/nfcvault_backup.enc")
        val sameOriginRel = WebDavSyncManager.resolveSameOriginRedirect(originHttps, originHttps, "/vault/v2/backup.enc", requireHttps = true)
        assertEquals("https://dav.example.com/vault/v2/backup.enc", sameOriginRel.toString())

        for (badLoc in listOf(
            "https://evil.example.net/steal",
            "http://dav.example.com/downgrade",
            "https://dav.example.com:8443/different-port",
            "https://user:pass@dav.example.com/userinfo",
        )) {
            try {
                WebDavSyncManager.resolveSameOriginRedirect(originHttps, originHttps, badLoc, requireHttps = true)
                fail("Expected SecurityException for redirect to $badLoc")
            } catch (_: SecurityException) {
                // expected
            }
        }

        // Live local HTTP two-origin redirect test (different ports = distinct origins)
        val serverBHit = AtomicBoolean(false)
        val serverBAuth = AtomicReference<String?>(null)
        val serverAFinalAuth = AtomicReference<String?>(null)

        val serverA = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val serverB = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            val portA = serverA.address.port
            val portB = serverB.address.port

            serverB.createContext("/steal") { ex ->
                serverBHit.set(true)
                serverBAuth.set(ex.requestHeaders.getFirst("Authorization"))
                val body = "STOLEN".toByteArray(Charsets.UTF_8)
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            serverA.createContext("/cross") { ex ->
                ex.responseHeaders.add("Location", "http://127.0.0.1:$portB/steal")
                ex.sendResponseHeaders(302, -1)
                ex.close()
            }
            serverA.createContext("/same") { ex ->
                ex.responseHeaders.add("Location", "/final")
                ex.sendResponseHeaders(307, -1)
                ex.close()
            }
            serverA.createContext("/final") { ex ->
                serverAFinalAuth.set(ex.requestHeaders.getFirst("Authorization"))
                val body = "OK-WEBDAV".toByteArray(Charsets.UTF_8)
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            serverA.start()
            serverB.start()

            // Cross-origin redirect MUST be blocked before contacting serverB
            try {
                WebDavSyncManager.executeRequestWithSameOriginRedirects(
                    initialUrlStr = "http://127.0.0.1:$portA/cross",
                    method = "GET",
                    username = "alice",
                    password = "super-secret-password",
                    requireHttps = false,
                )
                fail("Expected SecurityException on cross-origin WebDAV redirect")
            } catch (_: SecurityException) {
                // expected
            }
            assertFalse("Cross-origin host B must NEVER be contacted", serverBHit.get())
            assertNull("Cross-origin host B must NEVER receive Authorization header", serverBAuth.get())

            // Same-origin redirect succeeds with fresh Basic Authorization
            val okRes = WebDavSyncManager.executeRequestWithSameOriginRedirects(
                initialUrlStr = "http://127.0.0.1:$portA/same",
                method = "GET",
                username = "alice",
                password = "super-secret-password",
                requireHttps = false,
            )
            assertEquals(200, okRes.code)
            assertEquals("OK-WEBDAV", String(okRes.body, Charsets.UTF_8))
            assertTrue(serverAFinalAuth.get()?.startsWith("Basic ") == true)
        } finally {
            serverA.stop(0)
            serverB.stop(0)
        }
    }

    @Test
    fun webDavCryptoV2Uses600kIterationsAndDecryptsLegacyV1() {
        val sample = """[{"id":"c1","name":"Door"}]""".toByteArray(Charsets.UTF_8)
        val pass = "StrongVaultPass!2026"

        // New V2 encryption uses 600,000 iterations & AAD-protected header
        val v2 = WebDavSyncManager.encryptBlob(sample, pass)
        assertEquals(2 to WebDavSyncManager.DEFAULT_KDF_ITERATIONS, WebDavSyncManager.readBlobVersionAndIterations(v2))
        assertArrayEquals(sample, WebDavSyncManager.decryptBlob(v2, pass))

        // Header AAD tamper test: modifying versioned iteration byte must fail GCM authentication
        val tampered = v2.copyOf()
        tampered[8] = (tampered[8].toInt() xor 0x01).toByte()
        try {
            WebDavSyncManager.decryptBlob(tampered, pass)
            fail("Expected AEAD authentication failure on tampered V2 header")
        } catch (_: Exception) {
            // expected
        }

        // Legacy V1 (65,536 iterations) remains fully decryptable
        val v1 = WebDavSyncManager.encryptLegacyV1BlobForTest(sample, "LegacyPass2025")
        assertEquals(1 to WebDavSyncManager.LEGACY_KDF_ITERATIONS, WebDavSyncManager.readBlobVersionAndIterations(v1))
        assertArrayEquals(sample, WebDavSyncManager.decryptBlob(v1, "LegacyPass2025"))
    }

    @Test
    fun wscWifiCredentialParserEnforcesDepthLengthAndBudgetLimits() {
        fun tlv(type: Int, value: ByteArray): ByteArray {
            val out = ByteArrayOutputStream(4 + value.size)
            out.write((type shr 8) and 0xFF)
            out.write(type and 0xFF)
            out.write((value.size shr 8) and 0xFF)
            out.write(value.size and 0xFF)
            out.write(value)
            return out.toByteArray()
        }

        // 1. Valid nested WSC credential
        val inner = ByteArrayOutputStream().apply {
            write(tlv(0x1045, "Home_5G".toByteArray(Charsets.UTF_8)))
            write(tlv(0x1027, "Pass@2026".toByteArray(Charsets.UTF_8)))
        }.toByteArray()
        val validCred = tlv(0x100E, inner)
        val okRes = NdefCodec.parseWifiCredentialsBounded(validCred)
        assertTrue(okRes.ok)
        assertEquals("Home_5G", okRes.ssid)
        assertEquals("Pass@2026", okRes.pass)
        assertEquals("Home_5G" to "Pass@2026", NdefCodec.extractWifiCredentials(validCred))

        // 2. Truncated TLV length declaration -> rejected cleanly
        val truncated = byteArrayOf(0x10, 0x45, 0x00, 0x40, 'A'.code.toByte(), 'B'.code.toByte())
        val truncRes = NdefCodec.parseWifiCredentialsBounded(truncated)
        assertFalse(truncRes.ok)
        assertEquals("" to "", NdefCodec.extractWifiCredentials(truncated))

        // 3. Malicious deep nesting (500 nested 0x100E frames) -> rejected without StackOverflowError
        var deep = tlv(0x1045, "DeepNet".toByteArray(Charsets.UTF_8))
        for (i in 0 until 500) {
            deep = tlv(0x100E, deep)
        }
        val deepRes = NdefCodec.parseWifiCredentialsBounded(deep)
        assertFalse(deepRes.ok)
        assertEquals("" to "", NdefCodec.extractWifiCredentials(deep))

        // 4. Oversized payload -> rejected immediately
        val oversized = ByteArray(NdefCodec.WSC_MAX_INPUT_BYTES + 16)
        assertFalse(NdefCodec.parseWifiCredentialsBounded(oversized).ok)

        // 5. Excessive TLV count -> rejected by budget
        val manyTlvs = ByteArrayOutputStream().apply {
            val unit = tlv(0x1026, byteArrayOf(0x01))
            repeat(NdefCodec.WSC_MAX_TLV_COUNT + 10) { write(unit) }
        }.toByteArray()
        assertFalse(NdefCodec.parseWifiCredentialsBounded(manyTlvs).ok)
    }

    @Test
    fun backupFingerprintIncludesSummaryAndPreservesDistinctSummaries() {
        val backup = JSONArray()
            .put(
                JSONObject()
                    .put("id", "c_sum_1")
                    .put("name", "快捷卡片")
                    .put("kind", "text")
                    .put("summary", "https://a.example")
            )
            .put(
                JSONObject()
                    .put("id", "c_sum_2")
                    .put("name", "快捷卡片")
                    .put("kind", "text")
                    .put("summary", "https://b.example")
            )
            .put(
                JSONObject()
                    .put("id", "c_sum_3")
                    .put("name", "快捷卡片")
                    .put("kind", "text")
                    .put("summary", "https://a.example")
            )

        val res = VaultArchive.filterNewBackupCards(JSONArray(), backup)
        assertEquals(2, res.add.length())
        assertEquals(1, res.skip)
        val keptIds = (0 until res.add.length()).map { res.add.getJSONObject(it).getString("id") }.toSet()
        assertTrue(keptIds.contains("c_sum_1"))
        assertTrue(keptIds.contains("c_sum_2"))
        assertFalse(keptIds.contains("c_sum_3"))
    }

    @Test
    fun walletWidgetMasksCardNamesAndGroupsWhenAppLocked() {
        val cards = listOf(
            JSONObject().put("id", "c1").put("name", "公司门禁").put("group", "办公").put("kind", "url"),
            JSONObject().put("id", "c2").put("name", "家门卡").put("group", "私人").put("kind", "auto"),
        )

        val lockedActive = WalletWidgetProvider.resolvePresentation(
            locked = true,
            activeHceId = "c1",
            activeHceName = "公司门禁",
            topCards = cards,
        )
        assertTrue(lockedActive.masked)
        assertTrue(lockedActive.showStopButton)
        assertFalse(lockedActive.statusText.contains("公司门禁"))
        for (txt in lockedActive.slotTitles + lockedActive.slotSubtitles) {
            assertFalse("Locked widget must not expose card name", txt.contains("公司门禁") || txt.contains("家门卡"))
            assertFalse("Locked widget must not expose card group", txt.contains("办公") || txt.contains("私人"))
        }

        val lockedIdle = WalletWidgetProvider.resolvePresentation(
            locked = true,
            activeHceId = "",
            activeHceName = "",
            topCards = cards,
        )
        assertTrue(lockedIdle.masked)
        assertFalse(lockedIdle.showStopButton)

        val unlocked = WalletWidgetProvider.resolvePresentation(
            locked = false,
            activeHceId = "c1",
            activeHceName = "公司门禁",
            topCards = cards,
        )
        assertFalse(unlocked.masked)
        assertTrue(unlocked.statusText.contains("公司门禁"))
        assertEquals("公司门禁", unlocked.slotTitles[0])
        assertEquals("家门卡", unlocked.slotTitles[1])
    }

    @Test
    fun rootUidMountScriptRollsBackNewBindMountOnFailure() {
        val script = RootUidEngine.buildApplyMountScript(
            quotedTarget = "'/vendor/etc/libnfc-nxp.conf'",
            quotedPrev = "'/system/etc/libnfc-nci.conf'",
            quotedStage = "'/data/user/0/com.nfcvaultx.app/cache/patched_libnfc.conf'",
        )
        assertTrue(script.contains("MOUNTED_NEW=0"))
        assertTrue(script.contains("cleanup_on_fail()"))
        assertTrue(script.contains("trap 'cleanup_on_fail' EXIT"))
        assertTrue(script.contains("MOUNTED_NEW=1"))
        val mountIdx = script.indexOf("mount --bind")
        val flagIdx = script.indexOf("MOUNTED_NEW=1")
        val enableIdx = script.indexOf("svc nfc enable || exit 1")
        assertTrue("MOUNTED_NEW=1 must immediately follow mount --bind and precede svc nfc enable", mountIdx in 1 until flagIdx && flagIdx < enableIdx)
        val trapBlock = script.substring(script.indexOf("cleanup_on_fail()"), script.indexOf("trap 'cleanup_on_fail' EXIT"))
        assertTrue(trapBlock.contains("umount -l"))
        assertTrue(trapBlock.contains("rm -f"))
        assertTrue(trapBlock.contains("svc nfc enable"))
    }

    @Test
    fun automationVerifiedPreviewRejectsMutatedStepsToctou() {
        val originalSteps = JSONArray()
            .put(JSONObject().put("type", "toast").put("value1", "Hello Safe"))
            .put(JSONObject().put("type", "open_url").put("value1", "https://safe.example/home"))
        val mutatedSteps = JSONArray()
            .put(JSONObject().put("type", "toast").put("value1", "Hello Safe"))
            .put(JSONObject().put("type", "open_url").put("value1", "https://evil.example/phish"))

        val originalCards = JSONArray().put(
            JSONObject()
                .put("id", "auto_1")
                .put("name", "Morning")
                .put("kind", "auto")
                .put("autoSteps", originalSteps)
        )
        val mutatedCards = JSONArray().put(
            JSONObject()
                .put("id", "auto_1")
                .put("name", "Morning")
                .put("kind", "auto")
                .put("autoSteps", mutatedSteps)
        )

        val preview = AutomationEngine.AutomationPreview(
            cardId = "auto_1",
            title = "Morning",
            stepCount = 2,
            summaryLines = listOf("1. 弹出提示：Hello Safe", "2. 打开链接：https://safe.example/home"),
            error = "",
            stepsJson = AutomationEngine.canonicalizeStepsJson(originalSteps),
            stepsSha256 = AutomationEngine.computeStepsDigest(originalSteps),
        )

        assertNull(AutomationEngine.verifyPreviewSnapshot(originalCards.toString(), preview))
        val err = AutomationEngine.verifyPreviewSnapshot(mutatedCards.toString(), preview)
        assertNotNull("Expected TOCTOU mismatch rejection when autoSteps mutated", err)
        assertTrue(err!!.contains("已变更"))
        assertNotNull(AutomationEngine.verifyPreviewSnapshot(JSONArray().toString(), preview))
    }

    @Test
    fun hceKeepAliveNotificationMasksCardNameWhenLocked() {
        val (lockedTitle, lockedBody) = HceKeepAliveService.resolveNotificationContent(locked = true, cardName = "公司门禁卡")
        assertFalse("Locked notification must never contain card name", lockedTitle.contains("公司门禁卡"))
        assertFalse(lockedBody.contains("公司门禁卡"))
        assertTrue(lockedTitle.contains("NFC 卡片"))

        val (unlockedTitle, _) = HceKeepAliveService.resolveNotificationContent(locked = false, cardName = "公司门禁卡")
        assertTrue(unlockedTitle.contains("公司门禁卡"))
    }

    @Test
    fun vaultCardStorageEncryptsMigratesAndFallsBackSafelyOnFailure() {
        val keyGen = KeyGenerator.getInstance("AES").apply { init(256) }
        val secretKey = keyGen.generateKey()
        val workingCipher: () -> VaultCipher = { AesGcmRawVaultCipher(secretKey) }
        val failingCipher: () -> VaultCipher = {
            object : VaultCipher {
                override fun encrypt(plain: ByteArray): ByteArray = throw IllegalStateException("Keystore unavailable")
                override fun decrypt(blob: ByteArray): ByteArray = throw IllegalStateException("Keystore unavailable")
            }
        }

        val dir1 = Files.createTempDirectory("nfcvault_mig_ok").toFile()
        try {
            val sampleJson = """[{"id":"c1","name":"Door","uid":"04:11:22:33"}]"""
            val plainFile = File(dir1, "cards_v1.json")
            plainFile.writeText(sampleJson, Charsets.UTF_8)

            val storage = VaultCardStorage(dir1, workingCipher)
            val loaded = storage.readCardsJsonOrError(initialized = true)
            assertEquals(sampleJson, loaded)
            assertTrue("Encrypted cards_v1.enc must exist after migration", storage.encFile.isFile)
            assertFalse("Legacy plaintext cards_v1.json must be deleted after verified migration", plainFile.exists())
            assertFalse("Encrypted bytes on disk must not contain plaintext card name", String(storage.encFile.readBytes(), Charsets.UTF_8).contains("Door"))

            val corrupted = storage.encFile.readBytes()
            corrupted[corrupted.size - 1] = (corrupted[corrupted.size - 1].toInt() xor 0xFF).toByte()
            storage.encFile.writeBytes(corrupted)
            val errRes = storage.readCardsJsonOrError(initialized = true)
            assertTrue("Corrupt ciphertext must return __NFCVAULT_READ_ERROR__", errRes.startsWith("__NFCVAULT_READ_ERROR__"))
        } finally {
            dir1.deleteRecursively()
        }

        val dir2 = Files.createTempDirectory("nfcvault_mig_fail").toFile()
        try {
            val sampleJson = """[{"id":"c2","name":"KeepMe"}]"""
            val plainFile = File(dir2, "cards_v1.json")
            plainFile.writeText(sampleJson, Charsets.UTF_8)

            val storage = VaultCardStorage(dir2, failingCipher)
            val loaded = storage.readCardsJsonOrError(initialized = true)
            assertEquals(sampleJson, loaded)
            assertTrue("Legacy plaintext must be preserved when migration fails", plainFile.isFile)
            assertFalse("Partial cards_v1.enc must not remain after failed migration", storage.encFile.exists())
        } finally {
            dir2.deleteRecursively()
        }
    }

    @Test
    fun externalFileIoHelperValidatesMfdNtagBinAndM1DictBounds() {
        val mfd1k = ByteArray(1024) { it.toByte() }
        val (uid, size) = ExternalFileIoHelper.validateMfdDumpBytes(mfd1k)
        assertEquals(1024, size)
        assertEquals("00:01:02:03", uid)

        try {
            ExternalFileIoHelper.validateMfdDumpBytes(ByteArray(1500))
            fail("Non-standard MFD size must be rejected")
        } catch (_: IllegalArgumentException) {
            // expected
        }

        assertEquals(135, ExternalFileIoHelper.validateNtagBinBytes(ByteArray(540)))
        try {
            ExternalFileIoHelper.validateNtagBinBytes(ByteArray(541))
            fail("Unaligned NTAG bin must be rejected")
        } catch (_: IllegalArgumentException) {
            // expected
        }

        val parsedKeys = ExternalFileIoHelper.parseM1DictKeys("# comment\nFFFFFFFFFFFF\na0a1a2a3a4a5 // key\nshort\n")
        assertEquals(listOf("FFFFFFFFFFFF", "A0A1A2A3A4A5"), parsedKeys)
    }
}


