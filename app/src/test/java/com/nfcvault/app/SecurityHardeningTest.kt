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
import java.io.File
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.file.Files
import javax.crypto.KeyGenerator
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class SecurityHardeningTest {
    @Test
    fun compositeValuesPreserveContentWhitespace() {
        val item = JSONObject().put("value1", " Desk ").put("value2", " example ")
        assertEquals(" Desk " to " example ", NdefCodec.compositeValues("wifi", item))
        assertEquals("Desk" to " example ", NdefCodec.compositeValues("mime", item))
        item.put("value1", " A\nB ")
        assertEquals(" A\nB ", NdefCodec.compositeValues("text", item).first)
        assertEquals("A\nB", NdefCodec.compositeValues("url", item).first)
    }

    @Test
    fun compositeRejectsIncompleteInputBeforeEncodingLaterRows() {
        for (bad in listOf("null", """{"type":"unknown"}""", """{"type":"mime","value1":"text/plain"}""",
            """{"type":"mime","value1":"bad","value2":"body"}""", """{"type":"wifi","value1":"  "}""")) {
            assertTrue(NdefCodec.buildMultiRecordMessage("""[$bad,{"type":"text","value1":"ok"}]""").isEmpty())
        }
        assertTrue(NdefCodec.buildMultiRecordMessage("""[{"type":"text","value1":"ok"}]""", "bad").isEmpty())
    }


    @Test
    fun bluetoothAddressRequiresSixCompleteBytes() {
        for (value in listOf("ab:cd:01:23:45:67", "AB-CD-01-23-45-67", "ABCD01234567", "AB CD 01 23 45 67")) {
            assertEquals("ABCD01234567", NdefCodec.normalizeBluetoothMac(value))
        }
        for (value in listOf("AB/CD/01/23/45/67", "AB:CD:01:23:45:67Z", "A:BCD01234567", "ABCD01")) {
            assertNull(NdefCodec.normalizeBluetoothMac(value))
        }
        val invalid = """[{"type":"bluetooth","value1":"AB/CD/01/23/45/67"},{"type":"text","value1":"ok"}]"""
        assertTrue(NdefCodec.buildMultiRecordMessage(invalid).isEmpty())
    }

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
            fail("Expected SecurityException BEFORE any TCP connect to loopback")
        } catch (_: SecurityException) {
            // expected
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

        data class MiniResp(val status: Int, val reason: String, val headers: Map<String, String> = emptyMap(), val body: ByteArray = ByteArray(0))
        class MiniHttpServer(private val handler: (String, Map<String, String>) -> MiniResp) : AutoCloseable {
            private val socket = ServerSocket()
            @Volatile private var running = true
            val port: Int
            private val thread: Thread

            init {
                socket.bind(InetSocketAddress("127.0.0.1", 0))
                port = socket.localPort
                thread = Thread {
                    while (running) {
                        val client: Socket = try { socket.accept() } catch (_: Exception) { break }
                        try {
                            client.soTimeout = 3000
                            val reader = client.getInputStream().bufferedReader(Charsets.UTF_8)
                            val requestLine = reader.readLine() ?: continue
                            val path = requestLine.split(" ").getOrNull(1).orEmpty().substringBefore('?')
                            val reqHeaders = mutableMapOf<String, String>()
                            while (true) {
                                val line = reader.readLine() ?: break
                                if (line.isEmpty()) break
                                val colon = line.indexOf(':')
                                if (colon > 0) {
                                    reqHeaders[line.substring(0, colon).trim().lowercase()] = line.substring(colon + 1).trim()
                                }
                            }
                            val resp = handler(path, reqHeaders)
                            val out = client.getOutputStream()
                            val headerText = buildString {
                                append("HTTP/1.1 ").append(resp.status).append(' ').append(resp.reason).append("\r\n")
                                for ((k, v) in resp.headers) append(k).append(": ").append(v).append("\r\n")
                                append("Content-Length: ").append(resp.body.size).append("\r\n")
                                append("Connection: close\r\n\r\n")
                            }
                            out.write(headerText.toByteArray(Charsets.US_ASCII))
                            if (resp.body.isNotEmpty()) out.write(resp.body)
                            out.flush()
                        } finally {
                            try { client.close() } catch (_: Exception) {}
                        }
                    }
                }.apply { isDaemon = true; start() }
            }

            override fun close() {
                running = false
                try { socket.close() } catch (_: Exception) {}
                thread.join(1000)
            }
        }

        val serverB = MiniHttpServer { path, headers ->
            if (path == "/steal") {
                serverBHit.set(true)
                serverBAuth.set(headers["authorization"])
                MiniResp(200, "OK", body = "STOLEN".toByteArray(Charsets.UTF_8))
            } else {
                MiniResp(404, "Not Found")
            }
        }
        val serverA = MiniHttpServer { path, headers ->
            when (path) {
                "/cross" -> MiniResp(302, "Found", mapOf("Location" to "http://127.0.0.1:${serverB.port}/steal"))
                "/same" -> MiniResp(307, "Temporary Redirect", mapOf("Location" to "/final"))
                "/final" -> {
                    serverAFinalAuth.set(headers["authorization"])
                    MiniResp(200, "OK", body = "OK-WEBDAV".toByteArray(Charsets.UTF_8))
                }
                else -> MiniResp(404, "Not Found")
            }
        }
        try {
            val portA = serverA.port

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
            serverA.close()
            serverB.close()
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
    fun backupFingerprintExcludesSummaryAndDeduplicatesByRealPayload() {
        val backup = JSONArray()
            .put(
                JSONObject()
                    .put("id", "c_sum_1")
                    .put("name", "快捷卡片")
                    .put("kind", "url")
                    .put("payloadText", "https://a.example")
                    .put("summary", "旧摘要 A")
            )
            .put(
                JSONObject()
                    .put("id", "c_sum_2")
                    .put("name", "快捷卡片")
                    .put("kind", "url")
                    .put("payloadText", "https://b.example")
                    .put("summary", "摘要 B")
            )
            .put(
                JSONObject()
                    .put("id", "c_sum_3")
                    .put("name", "快捷卡片")
                    .put("kind", "url")
                    .put("payloadText", "https://a.example")
                    .put("summary", "修改后的摘要 A2")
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

    @Test
    fun proSessionIdParserAcceptsPrimaryAndLegacyKeys() {
        assertEquals("pro_1_abc", NfcSessionController.extractProSessionId("""{"proSessionId":"pro_1_abc"}"""))
        assertEquals("legacy_2", NfcSessionController.extractProSessionId("""{"__proSessionId":"legacy_2"}"""))
        assertEquals("primary_3", NfcSessionController.extractProSessionId("""{"proSessionId":"primary_3","__proSessionId":"legacy_3"}"""))
        assertEquals("", NfcSessionController.extractProSessionId(""))
        assertEquals("", NfcSessionController.extractProSessionId("not-json"))
    }

    @Test
    fun vaultCardStorageConcurrentMigrationAndWritesPreserveIntegrity() {
        val keyGen = KeyGenerator.getInstance("AES").apply { init(256) }
        val secretKey = keyGen.generateKey()
        val dir = Files.createTempDirectory("nfcvault_concurrent").toFile()
        val pool = Executors.newFixedThreadPool(8)
        try {
            val initialJson = """[{"id":"c0","name":"InitCard"}]"""
            File(dir, "cards_v1.json").writeText(initialJson, Charsets.UTF_8)

            val startLatch = CountDownLatch(1)
            val doneLatch = CountDownLatch(8)
            val errors = AtomicInteger(0)

            for (t in 0 until 8) {
                pool.execute {
                    try {
                        startLatch.await(3, TimeUnit.SECONDS)
                        val storeInstance = VaultCardStorage(dir, { AesGcmRawVaultCipher(secretKey) })
                        if (t % 2 == 0) {
                            val raw = storeInstance.readCardsJsonOrError(initialized = true)
                            if (raw.startsWith("__NFCVAULT_READ_ERROR__")) errors.incrementAndGet()
                            JSONArray(raw)
                        } else {
                            val ok = storeInstance.writeCardsJson("""[{"id":"c$t","name":"Card-$t"}]""")
                            if (!ok) errors.incrementAndGet()
                        }
                    } catch (_: Throwable) {
                        errors.incrementAndGet()
                    } finally {
                        doneLatch.countDown()
                    }
                }
            }
            startLatch.countDown()
            assertTrue("Concurrent vault tasks timed out", doneLatch.await(10, TimeUnit.SECONDS))
            assertEquals("Concurrent migration/writes must have 0 errors", 0, errors.get())

            val verifyStorage = VaultCardStorage(dir, { AesGcmRawVaultCipher(secretKey) })
            assertTrue("Encrypted cards_v1.enc must survive concurrent migration", verifyStorage.encFile.isFile)
            assertFalse("Legacy plaintext cards_v1.json must be removed", verifyStorage.legacyPlainFile.exists())
            val finalRaw = verifyStorage.readCardsJsonOrError(initialized = true)
            assertFalse(finalRaw.startsWith("__NFCVAULT_READ_ERROR__"))
            assertEquals(1, JSONArray(finalRaw).length())
        } finally {
            pool.shutdownNow()
            dir.deleteRecursively()
        }
    }

    @Test
    fun ndefCodecPreservesSingleColonRfc3986SchemesAndBlocksDangerousOnes() {
        assertEquals("bitcoin:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh?amount=0.01", NdefCodec.normalizeSafeUri("bitcoin:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh?amount=0.01"))
        assertEquals("ethereum:0x742d35Cc6634C0532925a3b844Bc454e4438f44e", NdefCodec.normalizeSafeUri("ethereum:0x742d35Cc6634C0532925a3b844Bc454e4438f44e"))
        assertEquals("lightning:alice@getalby.com", NdefCodec.normalizeSafeUri("lightning:alice@getalby.com"))
        assertEquals("spotify:track:123456", NdefCodec.normalizeSafeUri("spotify:track:123456"))
        assertEquals("https://example.com", NdefCodec.normalizeSafeUri("example.com"))

        for (bad in listOf("javascript:alert(1)", "data:text/html,hi", "file:///etc/hosts", "vbscript:msgbox(1)")) {
            try {
                NdefCodec.normalizeSafeUri(bad)
                fail("Expected IllegalArgumentException for dangerous URI scheme: $bad")
            } catch (_: IllegalArgumentException) {
                // expected
            }
        }
    }

    @Test
    fun localTriggerEngineBlocksDangerousUriAndEmbeddedSchemes() {
        assertEquals("https://example.com/ok", LocalTriggerEngine.validateTriggerUriString("https://example.com/ok"))
        assertEquals("weixin://scanqrcode", LocalTriggerEngine.validateTriggerUriString("weixin://scanqrcode"))
        assertEquals("spotify:track:abc", LocalTriggerEngine.validateEmbeddedSchemeParam("spotify:track:abc"))

        for (bad in listOf("content://com.android.contacts/data/1", "file:///data/local/tmp/a", "intent:#Intent;end", "javascript:alert(1)", "data:text/plain,x")) {
            assertNull("Expected dangerous trigger URI blocked: $bad", LocalTriggerEngine.validateTriggerUriString(bad))
            assertNull("Expected dangerous embedded scheme blocked: $bad", LocalTriggerEngine.validateEmbeddedSchemeParam(bad))
        }
        assertNull(LocalTriggerEngine.validateEmbeddedSchemeParam("https://example.com"))
    }

    @Test
    fun transitCardReaderHandlesDeepConstructedBerTlvAndPpse61Templates() {
        var payload = byteArrayOf(0x4F, 0x02, 0xAA.toByte(), 0xBB.toByte())
        for (level in 0 until 32) {
            val out = ByteArrayOutputStream()
            out.write(0x6F)
            if (payload.size < 128) {
                out.write(payload.size)
            } else {
                out.write(0x82)
                out.write((payload.size shr 8) and 0xFF)
                out.write(payload.size and 0xFF)
            }
            out.write(payload)
            payload = out.toByteArray()
        }
        val deepFound = TransitCardReader.findTlvValues(payload, "4F")
        assertTrue(deepFound.isEmpty())

        val tpl1 = byteArrayOf(0x61, 0x05, 0x4F, 0x03, 0xA0.toByte(), 0x00, 0x01)
        val tpl2 = byteArrayOf(0x61, 0x09, 0x4F, 0x03, 0xA0.toByte(), 0x00, 0x02, 0x50, 0x02, 'O'.code.toByte(), 'K'.code.toByte())
        val fci = tpl1 + tpl2
        val entries = TransitCardReader.extractPpseEntries(fci)
        assertEquals(2, entries.size)
        assertEquals("A00001" to "", entries[0])
        assertEquals("A00002" to "OK", entries[1])
    }

    @Test
    fun m1Block0BccAndEmptyBackupPreviewWorkCorrectly() {
        val validB0 = ByteArray(16)
        validB0[0] = 0x11; validB0[1] = 0x22; validB0[2] = 0x33; validB0[3] = 0x44
        validB0[4] = (0x11 xor 0x22 xor 0x33 xor 0x44).toByte()
        assertTrue(MifareClassicEngine.isValidBlock0Bcc(validB0))
        validB0[4] = (validB0[4].toInt() xor 0x01).toByte()
        assertFalse(MifareClassicEngine.isValidBlock0Bcc(validB0))

        val emptyRes = VaultArchive.filterNewBackupCards(JSONArray(), JSONArray())
        assertEquals(0, emptyRes.add.length())
        assertEquals(0, emptyRes.skip)
    }

    @Test
    fun customApduRulesSanitizerPreservesFrontendSchemaAndRejectsInvalidHex() {
        val raw = JSONArray()
            .put(
                JSONObject()
                    .put("label", "Door Handshake")
                    .put("matchPrefix", "00 A4 04 00 07 F0 01 02 03")
                    .put("responseHex", "4f4b9000")
                    .put("enabled", true)
            )
            .put(
                JSONObject()
                    .put("label", "Disabled Rule")
                    .put("matchPrefix", "80CA0000")
                    .put("responseHex", "9000")
                    .put("enabled", false)
            )
            .put(
                JSONObject()
                    .put("label", "Odd Hex Should Drop")
                    .put("matchPrefix", "00A41")
                    .put("responseHex", "9000")
            )
            .put(
                JSONObject()
                    .put("label", "Short SW Should Drop")
                    .put("matchPrefix", "00A4")
                    .put("responseHex", "90")
            )
            .toString()

        val sanitized = VaultWebBridge.sanitizeCustomApduRulesJson(raw)
        assertNotNull(sanitized)
        val arr = JSONArray(sanitized!!)
        assertEquals(2, arr.length())
        assertEquals("Door Handshake", arr.getJSONObject(0).getString("label"))
        assertEquals("00A4040007F0010203", arr.getJSONObject(0).getString("matchPrefix"))
        assertEquals("4F4B9000", arr.getJSONObject(0).getString("responseHex"))
        assertTrue(arr.getJSONObject(0).getBoolean("enabled"))
        assertFalse(arr.getJSONObject(1).getBoolean("enabled"))
        assertNull(VaultWebBridge.sanitizeCustomApduRulesJson("not-json"))
    }

    @Test
    fun ndefCodecAndLocalTriggerNormalizeHostPortWithoutMisclassifyingScheme() {
        assertEquals("https://ha.local:8123/api/webhook", NdefCodec.normalizeSafeUri("ha.local:8123/api/webhook"))
        assertEquals("https://localhost:8080/test", NdefCodec.normalizeSafeUri("localhost:8080/test"))
        assertEquals("https://ha.local:8123/api/webhook", LocalTriggerEngine.validateTriggerUriString("ha.local:8123/api/webhook"))
        assertEquals("spotify:track:123456", NdefCodec.normalizeSafeUri("spotify:track:123456"))
        assertEquals("bitcoin:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh", NdefCodec.normalizeSafeUri("bitcoin:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh"))
    }

    @Test
    fun automationEngineAllowsSpotifySingleColonUriAndBlocksDangerousSchemes() {
        assertTrue(AutomationEngine.isAllowedUrl("spotify:track:123456"))
        assertEquals("spotify:track:123456", AutomationEngine.normalizeAllowedUrl("spotify:track:123456"))
        assertEquals("https://ha.local:8123/hook", AutomationEngine.normalizeAllowedUrl("ha.local:8123/hook"))
        assertFalse(AutomationEngine.isAllowedUrl("javascript:alert(1)"))
        assertFalse(AutomationEngine.isAllowedUrl("file:///etc/hosts"))
        assertFalse(AutomationEngine.isAllowedUrl("content://com.android.contacts/1"))
    }

    @Test
    fun rootUidPatchNxpCoreConfHandles0xPrefixAndComments() {
        val sampleConf = """
            # header comment AB CD
            NXP_CORE_CONF={
                /* block comment 99 88 */
                0x20, 0x02, 0x07, 0x01, # inline FF EE
                0x33, 0x04, 0x01, 0x02, 0x03, 0x04
            }
        """.trimIndent()
        val logs = mutableListOf<String>()
        val patched = RootUidEngine.patchNxpCoreConf(
            conf = sampleConf,
            uidBytes = byteArrayOf(0xAA.toByte(), 0xBB.toByte(), 0xCC.toByte(), 0xDD.toByte()),
            sakByte = 0x08,
            atqaBytes = byteArrayOf(0x04, 0x00),
            atsBytes = null,
            logs = logs,
        )
        assertNotNull("Expected 0x-prefixed NXP_CORE_CONF with comments to patch cleanly", patched)
        assertTrue(patched!!.contains("AA, BB, CC, DD"))
        assertTrue(patched.contains("32, 01, 08"))
    }

    @Test
    fun appLockManagerLatchesTimeoutAndPreventsBackgroundResetBypass() {
        val (u1, bg1) = AppLockManager.transitionOnBackground(unlockedOnce = true, backgroundSinceMs = 0L, nowMs = 2_000L)
        assertTrue(u1)
        assertEquals(2_000L, bg1)

        val (u2, bg2) = AppLockManager.transitionOnBackground(unlockedOnce = u1, backgroundSinceMs = bg1, nowMs = 12_000L)
        assertTrue(u2)
        assertEquals(2_000L, bg2)

        val (u3, bg3) = AppLockManager.transitionOnBackground(
            unlockedOnce = u2,
            backgroundSinceMs = bg2,
            nowMs = 2_000L + AppLockManager.LOCK_TIMEOUT_MS + 500L
        )
        assertFalse("Expired background session must latch unlockedOnce=false", u3)
        assertEquals(0L, bg3)

        val (u4, bg4) = AppLockManager.transitionOnBackground(unlockedOnce = u3, backgroundSinceMs = bg3, nowMs = 100_000L)
        assertFalse(u4)
        assertEquals(0L, bg4)
        assertTrue(
            AppLockManager.evaluateNeedsUnlock(
                enabled = true,
                unlockedOnce = u4,
                backgroundSinceMs = bg4,
                nowMs = 100_500L,
            )
        )
    }

    @Test
    fun localTriggerEnginePreservesDeepLinksBlocksIntentFallbackAndSpoofedMusicHosts() {
        val alipay = "alipays://platformapi/startapp?appId=20000067&url=https://example.com"
        assertEquals(alipay, LocalTriggerEngine.validateTriggerUriString(alipay))

        val evilIntent = "intent://scan/#Intent;S.browser_fallback_url=https://evil.com;end"
        assertNull("intent:// fallback URL bypass must be rejected", LocalTriggerEngine.validateTriggerUriString(evilIntent))

        val prose = "分享一首歌 https://music.163.com/#/song?id=123456 快来听！"
        assertEquals("https://music.163.com/#/song?id=123456", LocalTriggerEngine.validateTriggerUriString(prose))

        assertTrue(LocalTriggerEngine.matchesHostDomain("music.163.com", "music.163.com"))
        assertTrue(LocalTriggerEngine.matchesHostDomain("y.music.163.com", "music.163.com"))
        assertFalse(LocalTriggerEngine.matchesHostDomain("music.163.com.evil.com", "music.163.com"))
        assertFalse(LocalTriggerEngine.matchesHostDomain("notbilibili.com", "bilibili.com"))
    }

    @Test
    fun rootUidPatchNxpCoreConfUpdatesNciLengthByteAndLittleEndianAtqa() {
        val sampleConf = """
            NXP_CORE_CONF={
                0x20, 0x02, 0x07, 0x01,
                0x33, 0x04, 0x01, 0x02, 0x03, 0x04
            }
        """.trimIndent()
        val logs = mutableListOf<String>()
        val patched = RootUidEngine.patchNxpCoreConf(
            conf = sampleConf,
            uidBytes = byteArrayOf(0xAA.toByte(), 0xBB.toByte(), 0xCC.toByte(), 0xDD.toByte()),
            sakByte = 0x08,
            atqaBytes = byteArrayOf(0x04, 0x00),
            atsBytes = null,
            logs = logs,
        )
        assertNotNull(patched)
        val body = patched!!.substringAfter("{").substringBefore("}")
        val bytes = Regex("""\b[0-9A-Fa-f]{2}\b""").findAll(body).map { it.value.toInt(16) }.toList()
        assertEquals(0x20, bytes[0])
        assertEquals(0x02, bytes[1])
        assertEquals(bytes.size - 3, bytes[2])
        assertEquals(4, bytes[3])
        assertTrue(patched.contains("30, 01, 04"))
        assertTrue(patched.contains("31, 01, 00"))
    }

    @Test
    fun externalFileIoHelperRejectsOversizedUtf8WithoutSilentTruncation() {
        val raw = "卡卡卡卡".toByteArray(Charsets.UTF_8) // 12 bytes
        assertEquals("卡卡卡卡", ExternalFileIoHelper.readUtf8Bounded(ByteArrayInputStream(raw), maxBytes = 12))
        try {
            ExternalFileIoHelper.readUtf8Bounded(ByteArrayInputStream(raw), maxBytes = 10)
            fail("Expected oversized UTF-8 stream to throw IllegalArgumentException instead of truncating silently")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun localTriggerEngineExtractsUrlFromNoSpaceChineseProse() {
        val proseNoSpace = "快听这首歌https://music.163.com/#/song?id=123456"
        assertEquals(
            "https://music.163.com/#/song?id=123456",
            LocalTriggerEngine.validateTriggerUriString(proseNoSpace)
        )
        assertEquals("https://example.com/path", LocalTriggerEngine.validateTriggerUriString("example.com/path"))
    }

    @Test
    fun cardImageStoreConfigurePinnedSslParametersHandlesPublicIpAndIdn() {
        val ipParams = javax.net.ssl.SSLParameters()
        CardImageStore.configurePinnedSslParameters(ipParams, "93.184.216.34")
        assertTrue("IP literal must not set SNIHostName", ipParams.serverNames.isNullOrEmpty())
        assertEquals("HTTPS", ipParams.endpointIdentificationAlgorithm)

        val idnParams = javax.net.ssl.SSLParameters()
        CardImageStore.configurePinnedSslParameters(idnParams, "例子.测试")
        assertEquals(1, idnParams.serverNames?.size ?: 0)
        assertEquals("xn--fsqu00a.xn--0zwm56d", (idnParams.serverNames?.first() as javax.net.ssl.SNIHostName).asciiName)
    }

    @Test
    fun vaultArchiveValidateBackupCardObjectChecksBgStyleAndMultiRecords() {
        val valid = JSONObject()
            .put("id", "c_valid")
            .put("name", "Card")
            .put("bgStyle", JSONObject().put("opacity", 90))
            .put("multiRecords", JSONArray().put(JSONObject().put("type", "url").put("value1", "https://example.com")))
        VaultArchive.validateBackupCardObject(valid)

        val badBgStyle = JSONObject().put("id", "c_bad1").put("name", "Card").put("bgStyle", "not-an-object")
        try {
            VaultArchive.validateBackupCardObject(badBgStyle)
            fail("Expected non-object bgStyle to be rejected")
        } catch (_: IllegalArgumentException) {
            // expected
        }

        val badMulti = JSONObject().put("id", "c_bad2").put("name", "Card").put("multiRecords", "not-an-array")
        try {
            VaultArchive.validateBackupCardObject(badMulti)
            fail("Expected non-array multiRecords to be rejected")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun ntagHardwareEngineOverflowDetectorCatchesNonZeroDataBeyondTargetUserEnd() {
        // 135-page NTAG215 dump (540 bytes) with non-zero payload on page 42 -> writing to NTAG213 (userEnd=39) must be flagged
        val dump215 = ByteArray(135 * 4)
        dump215[42 * 4] = 0x55
        assertTrue(NtagHardwareEngine.hasOverflowNonZeroData(dump215, userEnd = 39))
        // Same dump written to NTAG215 (userEnd=129) -> safe
        assertFalse(NtagHardwareEngine.hasOverflowNonZeroData(dump215, userEnd = 129))
        // Zero-padded pages beyond userEnd -> safe
        val empty215 = ByteArray(135 * 4)
        assertFalse(NtagHardwareEngine.hasOverflowNonZeroData(empty215, userEnd = 39))
    }

    @Test
    fun pendingRestoreStoreRejectsStaleOutOfOrderPreviewAndDuplicateConfirm() {
        val store = VaultArchive.PendingRestoreStore()
        val pendingB = JSONArray().put(JSONObject().put("id", "card_b").put("name", "B"))
        val pendingA = JSONArray().put(JSONObject().put("id", "card_a").put("name", "A"))

        // B (opId=2) returns first and publishes
        assertTrue(store.publish(VaultArchive.SOURCE_WEBDAV, pendingB, "[]", opId = 2L))
        // Stale A (opId=1) arrives later -> MUST be rejected without overwriting B
        assertFalse(store.publish(VaultArchive.SOURCE_WEBDAV, pendingA, "[]", opId = 1L))
        // Stale discard(opId=1) MUST NOT clear B
        store.discard(VaultArchive.SOURCE_WEBDAV, expectedOpId = 1L)
        // Confirming mismatched opId=1 MUST throw without consuming B
        try {
            store.takeForMerge(VaultArchive.SOURCE_WEBDAV, expectedOpId = 1L)
            fail("Expected mismatched opId=1 takeForMerge to fail")
        } catch (_: IllegalStateException) {
            // expected
        }
        // Confirming B (opId=2) atomically returns B
        val taken = store.takeForMerge(VaultArchive.SOURCE_WEBDAV, expectedOpId = 2L)
        assertEquals(2L, taken.opId)
        assertEquals("B", taken.pending.getJSONObject(0).getString("name"))
        // Duplicate confirm of B (opId=2) MUST fail because it was atomically consumed
        try {
            store.takeForMerge(VaultArchive.SOURCE_WEBDAV, expectedOpId = 2L)
            fail("Expected duplicate confirm of opId=2 to fail")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun ntagHardwareEngineOverflowBoundaryAndUnknownStorageCode() {
        // 1. Realistic full-chip NTAG213/215/216 dumps with factory non-zero DYN_LOCK(0xBD)/CFG0(0xFF)/CFG1(0x05)/PWD(0xFF)
        //    written back to the SAME chip model MUST be allowed (no false positive!)
        for ((pages, userEnd) in listOf(45 to 39, 135 to 129, 231 to 225)) {
            val realDump = ByteArray(pages * 4)
            realDump[(userEnd + 1) * 4 + 3] = 0xBD.toByte() // DYN_LOCK
            realDump[(userEnd + 2) * 4 + 3] = 0xFF.toByte() // CFG0 AUTH0=FF
            realDump[(userEnd + 3) * 4] = 0x05              // CFG1 ACCESS
            for (k in 0..3) realDump[(userEnd + 4) * 4 + k] = 0xFF.toByte() // PWD default
            assertFalse(
                "Same-model full dump ($pages pages, userEnd=$userEnd) with factory non-zero system pages must NOT be blocked",
                NtagHardwareEngine.hasOverflowNonZeroData(realDump, userEnd = userEnd)
            )
        }

        // 2. Full NTAG215 dump (135p) with real user data at page 42 written to NTAG213 (userEnd=39) MUST be blocked
        val dump215Overflow = ByteArray(135 * 4)
        dump215Overflow[42 * 4] = 0x55
        dump215Overflow[130 * 4 + 3] = 0xBD.toByte()
        assertTrue(NtagHardwareEngine.hasOverflowNonZeroData(dump215Overflow, userEnd = 39))

        // 3. Non-standard boundary dumpPages=44 / userEnd=39 with non-zero bytes in page 40..43 MUST be detected
        val dump44 = ByteArray(44 * 4)
        dump44[40 * 4] = 0x11
        assertTrue(
            "Boundary dumpPages=44/userEnd=39 with non-zero byte at page 40 must be flagged",
            NtagHardwareEngine.hasOverflowNonZeroData(dump44, userEnd = 39)
        )
        val dump44Last = ByteArray(44 * 4)
        dump44Last[43 * 4 + 3] = 0x7F
        assertTrue(
            "Boundary dumpPages=44/userEnd=39 with non-zero byte at final page 43 must be flagged",
            NtagHardwareEngine.hasOverflowNonZeroData(dump44Last, userEnd = 39)
        )
        assertFalse(NtagHardwareEngine.hasOverflowNonZeroData(ByteArray(44 * 4), userEnd = 39))

        // 4. Unknown NTAG storage code (0x17) & non-NXP vendor ID (0x02) must abort with error
        val unknownRes = NtagHardwareEngine.resolveSpecFromGetVersion(byteArrayOf(0x00, 0x04, 0x04, 0x02, 0x01, 0x00, 0x17, 0x03))
        assertNull(unknownRes.spec)
        assertTrue(unknownRes.error.contains("0x17"))

        val nonNxpRes = NtagHardwareEngine.resolveSpecFromGetVersion(byteArrayOf(0x00, 0x02, 0x04, 0x02, 0x01, 0x00, 0x0F, 0x03))
        assertNull("Non-NXP vendor ID must not be misidentified as NTAG213", nonNxpRes.spec)
        assertTrue(nonNxpRes.error.contains("0x02"))

        // 5. Known NTAG213/215/216 & Ultralight EV1 resolve accurately
        assertEquals("NTAG213", NtagHardwareEngine.resolveSpecFromGetVersion(byteArrayOf(0, 4, 4, 2, 1, 0, 0x0F, 3)).spec?.model)
        assertEquals("NTAG215", NtagHardwareEngine.resolveSpecFromGetVersion(byteArrayOf(0, 4, 4, 2, 1, 0, 0x11, 3)).spec?.model)
        assertEquals("NTAG216", NtagHardwareEngine.resolveSpecFromGetVersion(byteArrayOf(0, 4, 4, 2, 1, 0, 0x13, 3)).spec?.model)
        assertEquals(15, NtagHardwareEngine.resolveSpecFromGetVersion(byteArrayOf(0, 4, 3, 1, 1, 0, 0x0B, 3)).spec?.userEnd)
        assertEquals(35, NtagHardwareEngine.resolveSpecFromGetVersion(byteArrayOf(0, 4, 3, 1, 1, 0, 0x0E, 3)).spec?.userEnd)
    }

    @Test
    fun mifareClassicCapacityMismatchAndDumpTrailerKeyExtraction() {
        assertNull(MifareClassicEngine.validateDumpCapacity(1024, 1024, 16))
        val mismatch = MifareClassicEngine.validateDumpCapacity(4096, 1024, 16)
        assertNotNull("4K dump -> 1K card must be rejected", mismatch)
        assertTrue(mismatch!!.contains("4096") && mismatch.contains("1024"))

        val dump = ByteArray(1024)
        // Sector 0 trailer = block 3 (offset 48): KeyA = A1A2A3A4A5A6, KeyB = B1B2B3B4B5B6
        val off = 3 * 16
        for (i in 0 until 6) {
            dump[off + i] = (0xA1 + i).toByte()
            dump[off + 10 + i] = (0xB1 + i).toByte()
        }
        val keys = MifareClassicEngine.extractDumpSectorTrailerKeys(dump, 3)
        assertEquals(2, keys.size)
        assertEquals("A1A2A3A4A5A6", NdefCodec.bytesToHex(keys[0], ""))
        assertEquals("B1B2B3B4B5B6", NdefCodec.bytesToHex(keys[1], ""))
    }

    @Test
    fun rootUidPatchHandlesCommentBraceRejectsMultiCommandAndPreservesOffNfcOnRestore() {
        // 1. Closing brace `}` inside comment must NOT truncate NXP_CORE_CONF scanning
        val confWithBraceInComment = """
            NXP_CORE_CONF={
                # comment containing } closing brace
                /* block comment with } brace */
                20, 02, 07, 01,
                33, 04, 01, 02, 03, 04
            }
        """.trimIndent()
        val logs1 = mutableListOf<String>()
        val patched = RootUidEngine.patchNxpCoreConf(
            confWithBraceInComment,
            byteArrayOf(0x11, 0x22, 0x33, 0x44),
            null,
            null,
            null,
            logs1,
        )
        assertNotNull(patched)
        assertTrue(patched!!.contains("11, 22, 33, 44"))

        // 2. Multi-command block / mismatched NCI length header must be rejected instead of corrupted
        val multiCmdConf = """
            NXP_CORE_CONF={
                20, 02, 07, 01,
                33, 04, 01, 02, 03, 04,
                20, 02, 04, 01, 32, 01, 08
            }
        """.trimIndent()
        val logs2 = mutableListOf<String>()
        assertNull(
            "Multi-command NXP_CORE_CONF must be rejected rather than silently mangled",
            RootUidEngine.patchNxpCoreConf(multiCmdConf, byteArrayOf(0x11, 0x22, 0x33, 0x44), null, null, null, logs2)
        )

        // 3. Restore script with restoreNfcEnabled=false must NOT force-enable NFC
        val restoreOff = RootUidEngine.buildRestoreMountScript("'/vendor/etc/libnfc-nxp.conf'", restoreNfcEnabled = false)
        assertTrue(restoreOff.contains("RESTORE_NFC=0"))
        val applyFailOff = RootUidEngine.buildApplyMountScript("'/vendor/etc/libnfc-nxp.conf'", "''", "'/tmp/s'", restoreNfcOnFail = false)
        assertTrue(applyFailOff.contains("RESTORE_NFC=0"))
        assertTrue(applyFailOff.contains("ROLLBACK_MOUNT_CLEAN"))
    }

    @Test
    fun uriSafetyPolicyAllowsCommonDeepLinksStopsBeforeTrailingChineseAndBlocksUnknownSchemes() {
        // Common allowlisted schemes must pass
        for (okUri in listOf(
            "https://example.com/a",
            "alipays://platformapi/startapp?appId=20000067",
            "androidamap://navi?sourceApplication=nfcvault",
            "baidumap://map/direction",
            "weixin://dl/business/",
            "shortcuts://run-shortcut?name=Home",
            "orpheus://song/123456/?autoplay=1",
            "spotify:track:4cOdK2wGLETKBW3PvgPWqT",
            "tel:13800138000",
            "nfcvault://auto/card1",
            "homeassistant://navigate/lovelace",
            "mihome://home.mi.com/scene",
            "qqmap://map/routeplan",
            "alipay://platformapi/startapp",
            "tg://resolve?domain=nfcvault",
        )) {
            assertEquals(okUri, UriSafetyPolicy.normalizeAllowedUri(okUri, allowInternal = true))
            assertEquals(okUri, LocalTriggerEngine.validateTriggerUriString(okUri))
        }

        // Legitimate unencoded CJK URL paths and search queries MUST be preserved intact
        assertEquals(
            "https://zh.wikipedia.org/wiki/NFC标签",
            LocalTriggerEngine.validateTriggerUriString("https://zh.wikipedia.org/wiki/NFC标签")
        )
        assertEquals(
            "https://www.baidu.com/s?wd=蓝牙耳机",
            LocalTriggerEngine.validateTriggerUriString("https://www.baidu.com/s?wd=蓝牙耳机")
        )
        assertEquals(
            "https://docs.example.com/指南/快速开始",
            LocalTriggerEngine.validateTriggerUriString("https://docs.example.com/指南/快速开始")
        )

        // Chinese prose with NO spaces before AND after URL must NOT swallow trailing Chinese characters
        val middleUrl = "快听这首歌https://music.163.com/#/song?id=123456真的太好听了"
        assertEquals("https://music.163.com/#/song?id=123456", LocalTriggerEngine.validateTriggerUriString(middleUrl))
        val trailingChinese = "https://example.com/test?id=42点我打开"
        assertEquals("https://example.com/test?id=42", LocalTriggerEngine.validateTriggerUriString(trailingChinese))

        // Unknown / dangerous schemes rejected by strict allowlist across all 3 consumers
        for (blocked in listOf("javascript:alert(1)", "file:///etc/hosts", "content://a/b", "intent://x#Intent;end", "customunknown://foo")) {
            assertNull(LocalTriggerEngine.validateTriggerUriString(blocked))
            assertFalse(AutomationEngine.isAllowedUrl(blocked))
            try {
                NdefCodec.normalizeSafeUri(blocked)
                fail("Expected strict allowlist rejection for: $blocked")
            } catch (_: IllegalArgumentException) {
                // expected
            }
        }
    }

    @Test
    fun mainActivityShortcutSnapshotDetectsMutationAndDeletion() {
        val card1 = JSONObject()
            .put("id", "c_sc1")
            .put("kind", "url")
            .put("name", "门禁链接")
            .put("payloadText", "https://safe.example/door")
            .put("ndefBase64", "QUFB")
        val digest = computeShortcutCardDigest(card1)
        assertNull(verifyShortcutCardSnapshot(JSONArray().put(card1).toString(), "c_sc1", digest))

        val mutated = JSONObject(card1.toString()).put("payloadText", "https://evil.example/phish")
        val mutErr = verifyShortcutCardSnapshot(JSONArray().put(mutated).toString(), "c_sc1", digest)
        assertNotNull("Mutated shortcut card must be rejected", mutErr)
        assertTrue(mutErr!!.contains("已变更"))

        val delErr = verifyShortcutCardSnapshot("[]", "c_sc1", digest)
        assertNotNull("Deleted shortcut card must be rejected", delErr)
        assertTrue(delErr!!.contains("删除"))
    }

    @Test
    fun cardImageStoreResolvesRelativeOgUrlAndConfiguresAlpnBySdkInt() {
        val page = URL("https://music.example.com/album/123")
        assertEquals("https://music.example.com/covers/a.jpg", CardImageStore.resolveOgImageUrl(page, "/covers/a.jpg"))
        assertEquals("https://music.example.com/album/thumb.png", CardImageStore.resolveOgImageUrl(page, "thumb.png"))
        assertEquals("https://cdn.example.com/x.jpg", CardImageStore.resolveOgImageUrl(page, "//cdn.example.com/x.jpg"))
        assertNull("HTTP downgrade in OG image must be blocked", CardImageStore.resolveOgImageUrl(page, "http://cdn.example.com/x.jpg"))

        val qParams = javax.net.ssl.SSLParameters()
        CardImageStore.configurePinnedSslParameters(qParams, "example.com", sdkInt = 29)
        assertArrayEquals(arrayOf("http/1.1"), qParams.applicationProtocols)

        val preQParams = javax.net.ssl.SSLParameters()
        CardImageStore.configurePinnedSslParameters(preQParams, "example.com", sdkInt = 28)
        assertTrue(preQParams.applicationProtocols.isEmpty())
    }

    @Test
    fun vaultWebBridgeReflectionGuardEnsuresEveryJavascriptInterfaceIsLockedOrWhitelisted() {
        val reflected = VaultWebBridge::class.java.declaredMethods
            .filter { it.isAnnotationPresent(android.webkit.JavascriptInterface::class.java) }
        assertTrue("Expected at least 70 @JavascriptInterface methods", reflected.size >= 70)
        val reflectedNames = reflected.map { it.name }
        assertEquals(
            "Duplicate @JavascriptInterface overload detected via reflection",
            reflectedNames.size,
            reflectedNames.toSet().size
        )

        val reflectedSet = reflectedNames.toSet()
        for (exempt in VaultWebBridge.LOCK_EXEMPT_WHITELIST) {
            assertTrue("Stale whitelist entry not found on VaultWebBridge: $exempt", exempt in reflectedSet)
        }

        val sourceFile = listOf(
            File("src/main/java/com/nfcvault/app/VaultWebBridge.kt"),
            File("app/src/main/java/com/nfcvault/app/VaultWebBridge.kt"),
        ).firstOrNull { it.isFile }
        assertNotNull("VaultWebBridge.kt source must be accessible for lock-guard verification", sourceFile)
        val rawSrc = sourceFile!!.readText(Charsets.UTF_8)
        // Strip block & line comments so commented text can never trigger a false positive guard match
        val src = rawSrc
            .replace(Regex("""/\*[\s\S]*?\*/"""), " ")
            .replace(Regex("""(?m)//.*$"""), "")
        val declMatches = Regex("""@JavascriptInterface\s+fun\s+(\w+)\s*\(""").findAll(src).toList()
        val bodyByName = HashMap<String, String>()
        for (idx in declMatches.indices) {
            val name = declMatches[idx].groupValues[1]
            val start = declMatches[idx].range.first
            val limit = if (idx + 1 < declMatches.size) declMatches[idx + 1].range.first else src.length
            // Extract exact method body: scan past parameter list `(...)` to either `{...}` block or `=` single-expression
            var p = src.indexOf('(', start)
            var pDepth = 0
            while (p in start until limit) {
                if (src[p] == '(') pDepth++
                else if (src[p] == ')') {
                    pDepth--
                    if (pDepth == 0) { p++; break }
                }
                p++
            }
            var bodyEnd = limit
            var scan = p
            while (scan < limit && src[scan] != '{' && src[scan] != '=') scan++
            if (scan < limit && src[scan] == '{') {
                var bDepth = 0
                var k = scan
                while (k < limit) {
                    if (src[k] == '{') bDepth++
                    else if (src[k] == '}') {
                        bDepth--
                        if (bDepth == 0) { bodyEnd = k + 1; break }
                    }
                    k++
                }
            } else if (scan < limit && src[scan] == '=') {
                // Single-expression function may end with `{ ... }` lambda or at next top-level declaration
                val nextBrace = src.indexOf('{', scan)
                val nextFun = Regex("""(?m)^\s*(?:private|internal|public|override)?\s*fun\s+""").find(src, scan)?.range?.first ?: limit
                if (nextBrace in scan until minOf(limit, nextFun)) {
                    var bDepth = 0
                    var k = nextBrace
                    while (k < limit) {
                        if (src[k] == '{') bDepth++
                        else if (src[k] == '}') {
                            bDepth--
                            if (bDepth == 0) { bodyEnd = k + 1; break }
                        }
                        k++
                    }
                } else {
                    bodyEnd = minOf(limit, nextFun)
                }
            }
            bodyByName[name] = src.substring(start, bodyEnd)
        }

        val guardRegex = Regex("""isAppLocked\(\)|requireUnlocked\(|requireUnlockedOr\(""")
        for (name in reflectedSet) {
            val body = bodyByName[name]
            assertNotNull("Reflected @JavascriptInterface `$name` missing from VaultWebBridge.kt", body)
            val isGuarded = guardRegex.containsMatchIn(body!!)
            val isWhitelisted = name in VaultWebBridge.LOCK_EXEMPT_WHITELIST
            assertTrue(
                "Method `$name` must be either AppLock-guarded or in LOCK_EXEMPT_WHITELIST (guarded=$isGuarded, whitelisted=$isWhitelisted)",
                isGuarded != isWhitelisted
            )
        }
    }

    @Test
    fun vcardEscapeWscTrailingPaddingAndTransitPbocTimestampAndGetResponseGuard() {
        // 1. vCard escaping of \, ;, , + URL scheme allowlist enforcement
        val vcard = NdefCodec.buildVcardText("张;三,四\\五", "138;00", "a,b@c.com", "https://ex.com/a;b")
        assertEquals("张;三,四\\五", NdefCodec.displayVcardText(vcard.substringAfter("FN:").substringBefore("\r\n")))
        assertTrue(vcard.contains("FN:张\\;三\\,四\\\\五"))
        assertTrue(vcard.contains("N:;张\\;三\\,四\\\\五;;;"))
        assertTrue(vcard.contains("EMAIL:a\\,b@c.com"))
        try {
            NdefCodec.buildVcardText("Alice", "", "", "javascript:alert(1)")
            fail("Dangerous URI scheme in vCard URL must be blocked")
        } catch (_: IllegalArgumentException) {
            // expected
        }

        // 1b. AutomationEngine parameter validation for delay / volume_media / ringer_mode
        assertNotNull(AutomationEngine.validateStepsArray(JSONArray().put(JSONObject().put("type", "delay").put("value1", "99"))))
        assertNotNull(AutomationEngine.validateStepsArray(JSONArray().put(JSONObject().put("type", "volume_media").put("value1", "150"))))
        assertNotNull(AutomationEngine.validateStepsArray(JSONArray().put(JSONObject().put("type", "ringer_mode").put("value1", "loud"))))
        assertNull(AutomationEngine.validateStepsArray(JSONArray()
            .put(JSONObject().put("type", "delay").put("value1", "1.5"))
            .put(JSONObject().put("type", "volume_media").put("value1", "80"))
            .put(JSONObject().put("type", "ringer_mode").put("value1", "vibrate"))))

        // 2. WSC parser preserves credentials even with trailing 0x00 / 0xFF padding
        fun wscTlv(type: Int, value: ByteArray): ByteArray = ByteArrayOutputStream(4 + value.size).apply {
            write((type shr 8) and 0xFF)
            write(type and 0xFF)
            write((value.size shr 8) and 0xFF)
            write(value.size and 0xFF)
            write(value)
        }.toByteArray()
        val credWithPadding = ByteArrayOutputStream().apply {
            write(wscTlv(0x1045, "GuestNet".toByteArray(Charsets.UTF_8)))
            write(wscTlv(0x1027, "Secret99".toByteArray(Charsets.UTF_8)))
            write(byteArrayOf(0x00, 0x00, 0x00)) // 3 trailing zero padding bytes
        }.toByteArray()
        val paddedRes = NdefCodec.parseWifiCredentialsBounded(credWithPadding)
        assertTrue("Trailing zero padding after valid WSC TLVs must not discard credentials", paddedRes.ok)
        assertEquals("GuestNet", paddedRes.ssid)
        assertEquals("Secret99", paddedRes.pass)

        // 3. TransitCardReader PBOC timestamp validation & GET RESPONSE exhaustion returns full accumulated bytes + SW
        assertEquals("2026-12-29 08:30", TransitCardReader.formatPbocTimestamp("20261229", "083015"))
        assertEquals("时间未知", TransitCardReader.formatPbocTimestamp("20261399", "259999"))
        assertEquals("时间未知", TransitCardReader.formatPbocTimestamp("FFFFFFFF", "FFFFFF"))

        var calls = 0
        val exhausted = TransitCardReader.transceiveSmartWith(
            send = {
                calls += 1
                byteArrayOf(calls.toByte(), 0x61, 0x01)
            },
            cmd = byteArrayOf(0x00, 0xB2.toByte(), 0x01, 0xC4.toByte(), 0x00),
        )
        assertNotNull(exhausted)
        assertEquals(7 + 2, exhausted!!.size) // 1 initial + 6 GET RESPONSE payload bytes + trailing 61 01 SW
        assertEquals(0x61, exhausted[exhausted.size - 2].toInt() and 0xFF)
        assertEquals(0x01, exhausted[exhausted.size - 1].toInt() and 0xFF)
    }

    @Test
    fun sharedAndroidPackageRegexRejectsMalformedAarInMultiRecord() {
        assertTrue(AutomationEngine.PACKAGE_NAME_REGEX.matches("com.tencent.mm"))
        assertTrue(AutomationEngine.PACKAGE_NAME_REGEX.matches("org.example.demo"))
        assertTrue(AutomationEngine.PACKAGE_NAME_REGEX.matches("a.b"))
        for (bad in listOf("1.2.3", "a..b", ".com.foo", "com.", "com.example-app")) {
            assertFalse("Expected invalid package: $bad", AutomationEngine.PACKAGE_NAME_REGEX.matches(bad))
            assertEquals(0, NdefCodec.buildMultiRecordMessage("[]", bad).size)
        }
    }

    @Test
    fun shortcutDigestDetectsPayloadWhitespaceChange() {
        val base = JSONObject()
            .put("id", "c_ws")
            .put("kind", "wifi")
            .put("name", "Office Wi-Fi")
            .put("ndefBase64", "AAAA")
            .put("payloadText", "Desk")
            .put("summary", "Wi-Fi")
            .put("wifiPass", "pass1234")
            .put("uid", "04:11:22:33")
        val spaced = JSONObject(base.toString()).put("payloadText", " Desk ")
        val digest = computeShortcutCardDigest(base)
        assertNull(verifyShortcutCardSnapshot(JSONArray().put(base).toString(), "c_ws", digest))
        assertNotNull(verifyShortcutCardSnapshot(JSONArray().put(spaced).toString(), "c_ws", digest))
    }

    @Test
    fun sanitizeConsoleSourceHandlesNullAndQueries() {
        assertEquals("unknown", WebViewHostHelper.sanitizeConsoleSource(null))
        assertEquals("unknown", WebViewHostHelper.sanitizeConsoleSource(""))
        assertEquals("app.mjs", WebViewHostHelper.sanitizeConsoleSource("https://appassets.androidplatform.net/assets/web/app.mjs?v=361"))
        assertEquals("inline.js", WebViewHostHelper.sanitizeConsoleSource("inline.js"))
    }

    @Test
    fun strictHexBytesStringAndOversizedNdefRejection() {
        assertEquals("00A40400", NdefHceService.parseStrictHexBytesString("00 a4:04-00"))
        assertNull(NdefHceService.parseStrictHexBytesString("00A4Z"))
        assertNull(NdefHceService.parseStrictHexBytesString("44/00"))
        assertNull(NdefHceService.parseStrictHexBytesString("00A"))
        assertNull(NdefHceService.parseStrictHexBytesString(""))

        val badRules = JSONArray()
            .put(JSONObject().put("label", "bad").put("matchPrefix", "00A4Z").put("responseHex", "9000"))
            .put(JSONObject().put("label", "ok").put("matchPrefix", "00 a4").put("responseHex", "90 00"))
            .toString()
        val sanitized = JSONArray(VaultWebBridge.sanitizeCustomApduRulesJson(badRules)!!)
        assertEquals(1, sanitized.length())
        assertEquals("ok", sanitized.getJSONObject(0).getString("label"))

        assertNotNull(NdefHceService.buildNdefFileOrNull(ByteArray(0x7FFD)))
        assertNull(NdefHceService.buildNdefFileOrNull(ByteArray(0x7FFE)))

        val dictKeys = ExternalFileIoHelper.parseM1DictKeys(
            """
            # comment line
            aabbccddeeff AABBCCDDEEFFZ 11:22:33:44:55:66 1234/5678/9012
            """.trimIndent()
        )
        assertEquals(listOf("AABBCCDDEEFF", "112233445566"), dictKeys)
    }

    @Test
    fun parseHexUidEnforcesStrictHexAndAcceptsStandardUidLengths() {
        // Valid 4-, 7-, and 10-byte UIDs with standard separators
        assertArrayEquals(byteArrayOf(0x04, 0xA1.toByte(), 0xB2.toByte(), 0xC3.toByte()), NdefCodec.parseHexUid("04:A1:B2:C3"))
        assertEquals(7, NdefCodec.parseHexUid("04-01-02-03-04-05-06")?.size)
        assertEquals(10, NdefCodec.parseHexUid("04 01 02 03 04 05 06 07 08 09")?.size)
        assertEquals(4, NdefCodec.parseHexUid("04a1b2c3")?.size)

        // Dirty characters or invalid byte lengths MUST be rejected instead of silently stripped
        assertNull(NdefCodec.parseHexUid("04:A1:B2:C3Z"))
        assertNull(NdefCodec.parseHexUid("04/A1/B2/C3"))
        assertNull(NdefCodec.parseHexUid("04:A1:B2"))
        assertNull(NdefCodec.parseHexUid("04:A1:B2:C3:D4"))
        assertNull(NdefCodec.parseHexUid(""))
    }

    @Test
    fun vaultCardStorageFailClosedRollbackAndLegacyCleanupRetry() {
        val keyGen = KeyGenerator.getInstance("AES").apply { init(256) }
        val secretKey = keyGen.generateKey()
        val workingCipher: () -> VaultCipher = { AesGcmRawVaultCipher(secretKey) }
        val failingCipher: () -> VaultCipher = {
            object : VaultCipher {
                override fun encrypt(plain: ByteArray): ByteArray = throw IllegalStateException("Keystore error")
                override fun decrypt(blob: ByteArray): ByteArray = throw IllegalStateException("Keystore error")
            }
        }

        // C-01: Encryption failure on fresh vault MUST fail-closed and never create plaintext cards_v1.json
        val dir1 = Files.createTempDirectory("nfcvault_c01").toFile()
        try {
            val storage = VaultCardStorage(dir1, failingCipher)
            assertFalse("writeCardsJson must return false when encryption fails", storage.writeCardsJson("""[{"id":"c1","name":"Secret"}]"""))
            assertFalse("cards_v1.json must NOT be created on encrypt failure", storage.legacyPlainFile.exists())
            assertFalse("cards_v1.enc must NOT exist on encrypt failure", storage.encFile.exists())
        } finally {
            dir1.deleteRecursively()
        }

        // C-02: Failed legacy plaintext deletion must NOT claim completion and MUST retry on next access
        val dir2 = Files.createTempDirectory("nfcvault_c02").toFile()
        try {
            val sample = """[{"id":"c2","name":"MigrateMe"}]"""
            val plain = File(dir2, "cards_v1.json").apply { writeText(sample, Charsets.UTF_8) }
            var allowDelete = false
            val storage = VaultCardStorage(
                dir = dir2,
                cipherFactory = workingCipher,
                deleteFile = { f -> if (allowDelete) f.delete() else false },
            )
            val firstMig = storage.migrateLegacyPlaintextIfNeeded()
            assertFalse("Migration must not report full cleanup success when legacy delete fails", firstMig)
            assertEquals(VaultCardStorage.MigrationStatus.LEGACY_CLEANUP_PENDING, storage.lastMigrationStatus)
            assertTrue("Encrypted vault must still be created & verified", storage.encFile.isFile)
            assertTrue("Legacy plaintext remains pending cleanup", plain.isFile)

            // Next launch/access with working delete must retry even though encFile already exists
            allowDelete = true
            val retryMig = storage.migrateLegacyPlaintextIfNeeded()
            assertTrue("Retry migration must succeed and remove lingering plaintext", retryMig)
            assertEquals(VaultCardStorage.MigrationStatus.COMPLETED, storage.lastMigrationStatus)
            assertFalse("Legacy plaintext must be deleted on retry", plain.exists())
            assertEquals(sample, storage.readCardsJsonOrError(initialized = true))
        } finally {
            dir2.deleteRecursively()
        }

        // C-03: Backup-rollback replacement must preserve original vault intact when tmp->dst rename fails
        val dir3 = Files.createTempDirectory("nfcvault_c03").toFile()
        try {
            val dst = File(dir3, "cards_v1.enc").apply { writeText("OLD_VAULT_DATA", Charsets.UTF_8) }
            val tmp = File(dir3, "cards_v1.enc.tmp").apply { writeText("NEW_VAULT_DATA", Charsets.UTF_8) }
            var threw = false
            try {
                VaultCardStorage.replaceWithBackupRollback(
                    tmp = tmp,
                    dst = dst,
                    renameOp = { src, target ->
                        if (src == tmp && target == dst) false else src.renameTo(target)
                    },
                )
            } catch (_: java.io.IOException) {
                threw = true
            }
            assertTrue("Failed tmp->dst rename must throw IOException", threw)
            assertTrue("Original vault must still exist after rollback", dst.isFile)
            assertEquals("OLD_VAULT_DATA", dst.readText(Charsets.UTF_8))
        } finally {
            dir3.deleteRecursively()
        }
    }

    @Test
    fun webDavLegacyMigrationChecksCommitResultAndRetriesCleanup() {
        val store = HashMap<String, String>()
        store["username"] = "alice"
        store["password"] = "secret123"
        store["passphrase"] = "vaultKey!"

        var allowRemovalCommit = false
        val first = WebDavSyncManager.runLegacyCredentialMigration(
            hasLegacy = store.containsKey("username"),
            readLegacy = { store[it] ?: "" },
            hasEncrypted = { store.containsKey(it) },
            readEncrypted = { store[it] },
            protect = { "ENC:$it" },
            unprotect = { it?.removePrefix("ENC:") ?: "" },
            commitEncrypted = { updates -> store.putAll(updates); true },
            commitLegacyRemoval = {
                if (!allowRemovalCommit) false
                else {
                    store.remove("username"); store.remove("password"); store.remove("passphrase"); true
                }
            },
        )
        assertFalse("Migration must not report completed when legacy removal commit fails", first.completed)
        assertTrue("cleanupPending must stay true when legacy removal commit fails", first.cleanupPending)
        assertTrue("Legacy plaintext keys remain until removal commits", store.containsKey("password"))

        allowRemovalCommit = true
        val second = WebDavSyncManager.runLegacyCredentialMigration(
            hasLegacy = store.containsKey("username"),
            readLegacy = { store[it] ?: "" },
            hasEncrypted = { store.containsKey(it) },
            readEncrypted = { store[it] },
            protect = { "ENC:$it" },
            unprotect = { it?.removePrefix("ENC:") ?: "" },
            commitEncrypted = { updates -> store.putAll(updates); true },
            commitLegacyRemoval = {
                store.remove("username"); store.remove("password"); store.remove("passphrase"); true
            },
        )
        assertTrue(second.completed)
        assertFalse(second.cleanupPending)
        assertFalse(store.containsKey("username"))
        assertFalse(store.containsKey("password"))
        assertFalse(store.containsKey("passphrase"))
    }

    @Test
    fun ntagAndM1PartialDumpsDisableWritableDumpBase64AndFlagIncomplete() {
        // C-05: NTAG partial read (unreadPages > 0) must set ok=false, complete=false, partial=true, dumpBase64=""
        val ntagPartial = NtagHardwareEngine.buildReadDumpResult(
            uidHex = "04:11:22:33:44:55:66",
            spec = NtagHardwareEngine.SPEC_213,
            counter = 1,
            auth0Val = 4,
            packHex = "",
            pagesArr = JSONArray(),
            rawDumpBytes = ByteArray(45 * 4),
            unreadPages = 3,
            unreadUserPages = 3,
        )
        assertFalse(ntagPartial.getBoolean("ok"))
        assertFalse(ntagPartial.getBoolean("complete"))
        assertTrue(ntagPartial.getBoolean("partial"))
        assertEquals(3, ntagPartial.getInt("unreadPages"))
        assertEquals("", ntagPartial.getString("dumpBase64"))

        // Complete NTAG read emits ok=true, complete=true, non-empty dumpBase64
        val ntagFull = NtagHardwareEngine.buildReadDumpResult(
            uidHex = "04:11:22:33:44:55:66",
            spec = NtagHardwareEngine.SPEC_213,
            counter = 1,
            auth0Val = 0xFF,
            packHex = "",
            pagesArr = JSONArray(),
            rawDumpBytes = ByteArray(45 * 4),
            unreadPages = 0,
            unreadUserPages = 0,
        )
        assertTrue(ntagFull.getBoolean("ok"))
        assertTrue(ntagFull.getBoolean("complete"))
        assertFalse(ntagFull.getBoolean("partial"))
        assertTrue(ntagFull.getString("dumpBase64").isNotEmpty())

        // C-06: M1 partial read (unreadBlocks > 0) must set ok=false, complete=false, partial=true, dumpBase64=""
        val m1Partial = MifareClassicEngine.buildReadDumpResult(
            uidHex = "AA:BB:CC:DD",
            sakHex = "08",
            atqaHex = "0400",
            sizeBytes = 1024,
            sectorCount = 16,
            totalBlocks = 64,
            unlockedSectors = 12,
            unreadBlocks = 16,
            limitedSectors = 0,
            sectorsArr = JSONArray(),
            dumpBytes = ByteArray(1024),
        )
        assertFalse(m1Partial.getBoolean("ok"))
        assertFalse(m1Partial.getBoolean("complete"))
        assertTrue(m1Partial.getBoolean("partial"))
        assertEquals(16, m1Partial.getInt("unreadBlocks"))
        assertEquals("", m1Partial.getString("dumpBase64"))

        // Complete M1 read emits ok=true, complete=true, non-empty dumpBase64
        val m1Full = MifareClassicEngine.buildReadDumpResult(
            uidHex = "AA:BB:CC:DD",
            sakHex = "08",
            atqaHex = "0400",
            sizeBytes = 1024,
            sectorCount = 16,
            totalBlocks = 64,
            unlockedSectors = 16,
            unreadBlocks = 0,
            limitedSectors = 0,
            sectorsArr = JSONArray(),
            dumpBytes = ByteArray(1024),
        )
        assertTrue(m1Full.getBoolean("ok"))
        assertTrue(m1Full.getBoolean("complete"))
        assertFalse(m1Full.getBoolean("partial"))
        assertTrue(m1Full.getString("dumpBase64").isNotEmpty())
    }

    @Test
    fun customHceAidsRejectsMalformedJsonAndPersistsOnlyAfterSystemSuccess() {
        var persisted: String? = null
        // 1. Malformed JSON must fail without clearing persisted settings
        val badJson = NfcSessionController.applyCustomHceAidsWith(
            aidsJson = "not-valid-json",
            hasHce = true,
            registerAids = { true },
            removeAids = { true },
            persistAids = { persisted = it },
        )
        assertFalse(badJson.getBoolean("ok"))
        assertNull("Malformed JSON must not overwrite stored AIDs", persisted)

        // 2. Dirty hex AID must fail without touching store
        val badHex = NfcSessionController.applyCustomHceAidsWith(
            aidsJson = """["F001020304Z"]""",
            hasHce = true,
            registerAids = { true },
            removeAids = { true },
            persistAids = { persisted = it },
        )
        assertFalse(badHex.getBoolean("ok"))
        assertNull(persisted)

        // 3. System rejection or missing HCE or exception must NOT overwrite store
        val noHce = NfcSessionController.applyCustomHceAidsWith(
            aidsJson = """["F00102030405"]""",
            hasHce = false,
            registerAids = { true },
            removeAids = { true },
            persistAids = { persisted = it },
        )
        assertFalse(noHce.getBoolean("ok"))
        assertNull(persisted)

        val sysReject = NfcSessionController.applyCustomHceAidsWith(
            aidsJson = """["F00102030405"]""",
            hasHce = true,
            registerAids = { false },
            removeAids = { true },
            persistAids = { persisted = it },
        )
        assertFalse(sysReject.getBoolean("ok"))
        assertNull("Rejected system registration must not persist local AIDs", persisted)

        val sysThrow = NfcSessionController.applyCustomHceAidsWith(
            aidsJson = """["F00102030405"]""",
            hasHce = true,
            registerAids = { throw SecurityException("denied") },
            removeAids = { true },
            persistAids = { persisted = it },
        )
        assertFalse(sysThrow.getBoolean("ok"))
        assertNull(persisted)

        // 4. Successful system registration persists normalized AIDs and keeps standard NDEF AIDs
        var registeredList: List<String> = emptyList()
        val okRes = NfcSessionController.applyCustomHceAidsWith(
            aidsJson = """["f0 01:02-03 04 05"]""",
            hasHce = true,
            registerAids = { list -> registeredList = list; true },
            removeAids = { true },
            persistAids = { persisted = it },
        )
        assertTrue(okRes.getBoolean("ok"))
        assertEquals(1, okRes.getInt("count"))
        assertTrue(registeredList.contains("D2760000850101"))
        assertTrue(registeredList.contains("F00102030405"))
        assertEquals("""["F00102030405"]""", persisted)
    }

    @Test
    fun vaultCardStorageRecoversFromInterruptedBackupAndCleansStaleBackup() {
        val keyGen = KeyGenerator.getInstance("AES").apply { init(256) }
        val secretKey = keyGen.generateKey()
        val cipherFactory: () -> VaultCipher = { AesGcmRawVaultCipher(secretKey) }
        val dir = Files.createTempDirectory("nfcvault_bak_recover").toFile()
        try {
            val sample = """[{"id":"c_bak","name":"RecoveredCard"}]"""
            val encBytes = cipherFactory().encrypt(sample.toByteArray(Charsets.UTF_8))
            val storage = VaultCardStorage(dir, cipherFactory)
            // Simulate crash window: cards_v1.enc moved to cards_v1.enc.bak before tmp -> dst completed
            storage.encBackupFile.writeBytes(encBytes)
            assertFalse(storage.encFile.exists())
            assertTrue("hasAnyVaultFile must detect recoverable backup", storage.hasAnyVaultFile())
            assertTrue("recoverBackupIfNeeded must restore cards_v1.enc", storage.encFile.isFile)
            assertFalse("Restored backup file must no longer linger", storage.encBackupFile.exists())
            assertEquals(sample, storage.readCardsJsonOrError(initialized = true))

            // Simulate leftover stale .bak alongside valid cards_v1.enc -> cleaned after successful decrypt
            storage.encBackupFile.writeBytes(byteArrayOf(1, 2, 3))
            assertEquals(sample, storage.readCardsRawStrict())
            assertFalse("Stale .bak must be cleaned after verified decrypt", storage.encBackupFile.exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun vaultArchiveStripsUntrustedBgImageAndHceAidsRejectsNonStringElements() {
        // Backup card carrying bgImage without embedded _jpg must have bgImage/bgStyle stripped
        val tampered = JSONObject()
            .put("id", "c_bad_bg")
            .put("name", "Tampered")
            .put("bgImage", "bg_victim_card.jpg")
            .put("bgStyle", JSONObject().put("scale", 1.2))
        VaultArchive.stripUntrustedBgImage(tampered)
        assertFalse(tampered.has("bgImage"))
        assertFalse(tampered.has("bgStyle"))
        assertFalse(tampered.has("_jpg"))

        // Non-string JSONArray elements (null, number) in custom HCE AIDs must be rejected cleanly
        var persisted: String? = null
        val nullElem = NfcSessionController.applyCustomHceAidsWith(
            aidsJson = """[null, "F00102030405"]""",
            hasHce = true,
            registerAids = { true },
            removeAids = { true },
            persistAids = { persisted = it },
        )
        assertFalse(nullElem.getBoolean("ok"))
        assertNull(persisted)

        val numElem = NfcSessionController.applyCustomHceAidsWith(
            aidsJson = """[1234567890]""",
            hasHce = true,
            registerAids = { true },
            removeAids = { true },
            persistAids = { persisted = it },
        )
        assertFalse(numElem.getBoolean("ok"))
        assertNull(persisted)
    }

    @Test
    fun ndefHceReadCompletionRequiresStartFromOffsetZeroAndDoesNotDoubleFire() {
        // 1. Tail-only read without reading offset 0 must NOT trigger completion
        val (s0, c0) = NdefHceService.evaluateNdefReadCompletion(startedBefore = false, offset = 18, toRead = 2, fileSize = 20)
        assertFalse(s0)
        assertFalse(c0)

        // 2. Standard Type 4 2-step read (NLEN at offset 0..2, then payload offset 2..20) triggers once
        val (s1, c1) = NdefHceService.evaluateNdefReadCompletion(startedBefore = false, offset = 0, toRead = 2, fileSize = 20)
        assertTrue(s1)
        assertFalse(c1)
        val (s2, c2) = NdefHceService.evaluateNdefReadCompletion(startedBefore = s1, offset = 2, toRead = 18, fileSize = 20)
        assertFalse(s2)
        assertTrue(c2)

        // 3. Repeated tail read immediately after completion must NOT double-fire
        val (s3, c3) = NdefHceService.evaluateNdefReadCompletion(startedBefore = s2, offset = 18, toRead = 2, fileSize = 20)
        assertFalse(s3)
        assertFalse(c3)

        // 4. Single-shot read covering offset 0..fileSize triggers immediately and resets
        val (s4, c4) = NdefHceService.evaluateNdefReadCompletion(startedBefore = false, offset = 0, toRead = 20, fileSize = 20)
        assertFalse(s4)
        assertTrue(c4)
    }

    @Test
    fun vaultArchiveImageCapAndTagDiagnosticsVendorVersionProbe() {
        // 1. VaultArchive.decodeValidatedBackupImageBase64 enforces strict Base64 + 2 MiB limit symmetrically with export
        val okBytes = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte())
        val okB64 = java.util.Base64.getEncoder().encodeToString(okBytes)
        assertArrayEquals(okBytes, VaultArchive.decodeValidatedBackupImageBase64("  $okB64\r\n"))
        try {
            VaultArchive.decodeValidatedBackupImageBase64("AAAA!@#\$")
            fail("Non-Base64 garbage characters must be rejected strictly")
        } catch (_: IllegalArgumentException) {
            // expected
        }

        // 1b. AppLockManager.evaluateNeedsUnlock fails closed on negative clock delta
        assertTrue(
            "Negative monotonic delta must fail closed and require unlock",
            AppLockManager.evaluateNeedsUnlock(
                enabled = true,
                unlockedOnce = true,
                backgroundSinceMs = 10_000L,
                nowMs = 9_999L,
                isSafeDeactivation = false,
            )
        )

        val tooBigBytes = ByteArray(VaultArchive.MAX_SINGLE_IMAGE_BYTES + 1)
        val tooBigB64 = java.util.Base64.getEncoder().encodeToString(tooBigBytes)
        try {
            VaultArchive.decodeValidatedBackupImageBase64(tooBigB64)
            fail("Single backup image > 2 MiB must be rejected")
        } catch (_: IllegalArgumentException) {
            // expected
        }

        // 2. TagDiagnosticsEngine.resolveVersionProbe checks NXP vendor ID & product type (NTAG21x + Ultralight EV1)
        val ntag213 = TagDiagnosticsEngine.resolveVersionProbe(byteArrayOf(0, 4, 4, 2, 1, 0, 0x0F, 3))
        assertEquals("NXP NTAG213 (144 B)", ntag213?.chipFamily)
        assertEquals(41, ntag213?.cfgPage)

        val ulEv1 = TagDiagnosticsEngine.resolveVersionProbe(byteArrayOf(0, 4, 3, 1, 1, 0, 0x0E, 3))
        assertEquals("NXP Ultralight EV1 (128 B)", ulEv1?.chipFamily)
        assertEquals(37, ulEv1?.cfgPage)

        val nonNxp = TagDiagnosticsEngine.resolveVersionProbe(byteArrayOf(0, 2, 4, 2, 1, 0, 0x0F, 3))
        assertNotNull(nonNxp)
        assertTrue("Non-NXP vendor ID must not be mislabeled as NXP NTAG213", nonNxp!!.chipFamily.contains("非 NXP"))
        assertEquals(-1, nonNxp.cfgPage)
        assertNull(TagDiagnosticsEngine.resolveVersionProbe(byteArrayOf(0, 4, 4)))
    }

    @Test
    fun readSessionInterruptEventEmitsOncePerActiveSessionAndSkipsIdle() {
        val tracker = NfcSessionController.ReadSessionInterruptTracker()
        // No active read session -> no interrupt event emitted
        assertNull(tracker.clearAndBuildInterruptEvent("pause"))
        assertNull(NfcSessionController.buildReadInterruptedEventJson("", "pause"))
        assertNull(NfcSessionController.buildReadInterruptedEventJson("   ", "incoming"))

        // Pause interrupts active session once; duplicate pause does not re-emit
        tracker.start("auto_scan_1_abc")
        val pauseEvent = JSONObject(tracker.clearAndBuildInterruptEvent("pause")!!)
        assertEquals("auto_scan_1_abc", pauseEvent.getString("scanSessionId"))
        assertEquals("pause", pauseEvent.getString("reason"))
        assertEquals("", tracker.current())
        assertNull("Repeated pause must not emit a duplicate interrupt event", tracker.clearAndBuildInterruptEvent("pause"))

        // Incoming tag & HCE takeover report their exact previous session ID and reason
        tracker.start("read_scan_2_def")
        val incomingEvent = JSONObject(tracker.clearAndBuildInterruptEvent("incoming")!!)
        assertEquals("read_scan_2_def", incomingEvent.getString("scanSessionId"))
        assertEquals("incoming", incomingEvent.getString("reason"))

        tracker.start("read_scan_3_ghi")
        val hceEvent = JSONObject(tracker.clearAndBuildInterruptEvent("hce")!!)
        assertEquals("read_scan_3_ghi", hceEvent.getString("scanSessionId"))
        assertEquals("hce", hceEvent.getString("reason"))
    }

    @Test
    fun readSnapshotRetainsAcceptedIdAfterSilentStopAndInterrupt() {
        val tracker = NfcSessionController.ReadSessionInterruptTracker()
        assertEquals("", tracker.lastStarted)
        tracker.start("A")
        assertNull(tracker.clearAndBuildInterruptEvent(null))
        assertEquals("", tracker.current())
        assertEquals("A", tracker.lastStarted)
        tracker.start("B")
        val event = JSONObject(tracker.clearAndBuildInterruptEvent("pause")!!)
        assertEquals("B", event.getString("scanSessionId"))
        assertEquals("B", tracker.lastStarted)
        assertEquals("", tracker.current())
    }

    @Test
    fun v369SecurityHardeningCoversEphemeralUnlockUriControlsBroadcastTargetsAndIpv6Ssrf() {
        // 1. K-P1-1: ephemeralUnlock must never flip global unlockedOnce state
        val (stillLocked, stillBg) = AppLockManager.nextUnlockedStateOnAuthSuccess(
            currentUnlockedOnce = false,
            currentBackgroundSinceMs = 12_345L,
            ephemeralUnlock = true,
        )
        assertFalse(stillLocked)
        assertEquals(12_345L, stillBg)
        val (nowUnlocked, clearedBg) = AppLockManager.nextUnlockedStateOnAuthSuccess(
            currentUnlockedOnce = false,
            currentBackgroundSinceMs = 12_345L,
            ephemeralUnlock = false,
        )
        assertTrue(nowUnlocked)
        assertEquals(0L, clearedBg)

        // 2. Supplement #1: UriSafetyPolicy rejects control chars & protocol-relative //
        for (bad in listOf("//evil.example/path", "https://example.com/a\r\nb", "https://example.com/\u0000x")) {
            assertNull("Expected trigger URI rejected: $bad", UriSafetyPolicy.extractAndValidateTriggerUri(bad))
            try {
                UriSafetyPolicy.normalizeAllowedUri(bad)
                fail("Expected normalizeAllowedUri to reject: $bad")
            } catch (_: IllegalArgumentException) {
                // expected
            }
        }
        assertNull(UriSafetyPolicy.validateEmbeddedAppScheme("weixin://scan\r\nqrcode"))

        // 3. K-P1-6 & K-P1-7: trusted embedded scheme hosts & strict AAR package validation
        assertTrue(LocalTriggerEngine.isTrustedEmbeddedSchemeHost("qr.alipay.com"))
        assertTrue(LocalTriggerEngine.isTrustedEmbeddedSchemeHost("sub.weixin.qq.com"))
        assertFalse(LocalTriggerEngine.isTrustedEmbeddedSchemeHost("evil.example.com"))
        assertEquals("com.tencent.mm", LocalTriggerEngine.sanitizeAarPackage("com.tencent.mm", "com.nfcvault.app"))
        assertNull(LocalTriggerEngine.sanitizeAarPackage("com.nfcvault.app", "com.nfcvault.app"))
        assertNull(LocalTriggerEngine.sanitizeAarPackage("com.nfcvault.app.debug", "com.nfcvault.app"))
        assertNull(LocalTriggerEngine.sanitizeAarPackage("com.nfcvaultx.app", "com.nfcvaultx.app.debug"))
        assertNull(LocalTriggerEngine.sanitizeAarPackage("com.nfcvaultx.app.debug", "com.nfcvaultx.app"))
        assertNull(LocalTriggerEngine.sanitizeAarPackage("bad pkg/name", "com.nfcvaultx.app"))

        // 4. K-P1-4: AutomationEngine broadcast optional target package & expanded blocked prefixes
        assertEquals("com.joaomgcd.tasker" to "com.joaomgcd.tasker.ACTION_RUN", AutomationEngine.parseBroadcastTarget("com.joaomgcd.tasker/com.joaomgcd.tasker.ACTION_RUN"))
        assertEquals(null to "com.example.MY_ACTION", AutomationEngine.parseBroadcastTarget("com.example.MY_ACTION"))
        assertNull(AutomationEngine.parseBroadcastTarget("com.nfcvault.app/com.example.ACTION"))
        assertNull(AutomationEngine.parseBroadcastTarget("com.nfcvaultx.app/com.example.ACTION"))
        assertNull(AutomationEngine.parseBroadcastTarget("com.nfcvaultx.app.debug/com.example.ACTION"))
        assertNull(AutomationEngine.parseBroadcastTarget("com.nfcvaultx.INTERNAL_ACTION"))
        assertNull(AutomationEngine.parseBroadcastTarget("com.google.android.gms.ACTION"))
        assertNull(AutomationEngine.parseBroadcastTarget("com.oplus.system.ACTION"))

        // 5. K-P1-8 & 3.4: RootUidEngine stdin heredoc preserves exact conf indentation while trimming shell skeleton
        val indentedConf = "    NXP_CORE_CONF={ 20, 02, 05, 01, 33, 02, 04, 01 }\n    # indented line\n"
        val stdinScript = RootUidEngine.buildApplyMountScript(
            quotedTarget = "'/vendor/etc/libnfc-nxp.conf'",
            quotedPrev = "''",
            quotedStage = "''",
            restoreNfcOnFail = true,
            patchedConfContent = indentedConf,
        )
        assertTrue("Script skeleton must be trimmed cleanly", stdinScript.startsWith("set -e\n"))
        assertTrue(stdinScript.contains("umask 022"))
        assertTrue(stdinScript.contains("cat <<'NFCVAULT_CONF_EOF_"))
        assertTrue("Heredoc body must preserve original leading indentation byte-for-byte", stdinScript.contains(indentedConf))
        assertFalse(stdinScript.contains("cp \"\$STAGE\""))
        val logs = mutableListOf<String>()
        val confWithHashSlashStar = """
            NXP_CORE_CONF={
              # comment with /* stray opener
              20, 02, 07, 01, 33, 04, 01, 02, 03, 04
            }
        """.trimIndent()
        val patched = RootUidEngine.patchNxpCoreConf(confWithHashSlashStar, byteArrayOf(0x0A, 0x0B, 0x0C, 0x0D), null, null, null, logs)
        assertNotNull("Hash comment containing /* must not swallow valid NCI bytes", patched)

        // 6. P2 WebDavSyncManager same-origin guard
        assertTrue(WebDavSyncManager.isSameServerOrigin("https://dav.example.com/a", "https://DAV.EXAMPLE.COM:443/b"))
        assertFalse(WebDavSyncManager.isSameServerOrigin("https://dav.example.com/a", "https://evil.example.com/a"))
        assertFalse(WebDavSyncManager.isSameServerOrigin("https://dav.example.com/a", "https://dav.example.com:8443/a"))

        // 7. Supplement #3: CardImageStore IPv6 transition blocks & strict safe image filename
        for (ip in listOf("2001:0000:4136:e378:8000:63bf:3fff:fdd2", "2001:db8::1", "64:ff9b:1::1", "::ffff:0:127.0.0.1")) {
            assertTrue("Expected IPv6 transition/reserved address blocked: $ip", CardImageStore.isBlockedNetworkAddress(InetAddress.getByName(ip)))
        }
        assertTrue(CardImageStore.isSafeImageFileName("bg_1700000000000_abcdef123456.jpg"))
        assertFalse(CardImageStore.isSafeImageFileName("."))
        assertFalse(CardImageStore.isSafeImageFileName(".."))
        assertFalse(CardImageStore.isSafeImageFileName("a..b.jpg"))
    }

    @Test
    fun v372MediaMetadataExtractionHandlesNetEaseQqSpotifyBilibiliAndPreservesSsrfHttpBlock() {
        // 1. Trusted media HTTP->HTTPS upgrade works ONLY for official media/CDN domains, never arbitrary hosts
        assertEquals("https://p1.music.126.net/abc.jpg", CardImageStore.resolveOgImageUrl(URL("https://music.163.com/song?id=1"), "http://p1.music.126.net/abc.jpg"))
        assertEquals("https://y.gtimg.cn/music/photo_new/T002R500x500M000abc.jpg", CardImageStore.resolveOgImageUrl(URL("https://y.qq.com/"), "http://y.gtimg.cn/music/photo_new/T002R500x500M000abc.jpg"))
        assertEquals("https://i0.hdslb.com/bfs/archive/x.jpg", CardImageStore.resolveOgImageUrl(URL("https://www.bilibili.com/"), "http://i0.hdslb.com/bfs/archive/x.jpg"))
        assertNull("Untrusted HTTP OG image must remain blocked", CardImageStore.resolveOgImageUrl(URL("https://music.163.com/"), "http://evil.example.com/a.jpg"))
        assertEquals("http://evil.example.com/a", CardImageStore.upgradeTrustedMediaUrl("http://evil.example.com/a"))
        assertEquals("https://y.music.163.com/m/song?id=404465743", CardImageStore.upgradeTrustedMediaUrl("http://y.music.163.com/m/song?id=404465743"))

        // 2. Spotify canonical URL + title cleaning
        assertEquals(
            "https://open.spotify.com/track/4PNii2qmrTZD0fzQ7gr0UT",
            CardImageStore.extractCanonicalSpotifyUrl("https://open.spotify.com/track/4PNii2qmrTZD0fzQ7gr0UT?sci=spotify%3Acard-config%3Aabc")
        )
        assertEquals("水星", CardImageStore.cleanMediaTitle("水星 - song and lyrics by Lovely Summer Chan | Spotify", "open.spotify.com"))

        // 3. NetEase ID extraction, JSON-LD / song detail parsing, and title cleaning
        assertEquals("song" to "404465743", CardImageStore.extractNetEaseMediaId("https://y.music.163.com/m/song?id=404465743&uct2=abc"))
        assertEquals("playlist" to "987654", CardImageStore.extractNetEaseMediaId("https://music.163.com/playlist/987654"))
        val neJson = """{"songs":[{"name":"水星 (Suisei)","album":{"picUrl":"http://p2.music.126.net/cover123.jpg"}}]}"""
        val (neTitle, nePic) = CardImageStore.parseNetEaseSongDetailJson(neJson)
        assertEquals("水星 (Suisei)", neTitle)
        assertEquals("http://p2.music.126.net/cover123.jpg", nePic)
        assertEquals(
            "http://p1.music.126.net/ld.jpg",
            CardImageStore.extractCoverImageUrl("""<script type="application/ld+json">{"images":["http:\/\/p1.music.126.net\/ld.jpg"]}</script>""", "music.163.com")
        )

        // 4. QQ Music ID & album cover extraction
        val qqHtml = """<script>window.__ssrFirstPageData__={"songmid":"0039MnYb0qxYhV","songid":102065756,"albummid":"002Neh8l0uciQZ"};</script><title>雨爱 - QQ音乐-千万正版音乐</title>"""
        assertEquals("0039MnYb0qxYhV" to "102065756", CardImageStore.extractQqMusicIds("https://c6.y.qq.com/base/fcgi-bin/u?__=sumYVbg4Uf7z", qqHtml))
        assertEquals("https://y.gtimg.cn/music/photo_new/T002R500x500M000002Neh8l0uciQZ.jpg", CardImageStore.extractQqAlbumCoverUrl(qqHtml))
        assertEquals("雨爱", CardImageStore.extractPageTitle(qqHtml, "y.qq.com"))

        // 5. Bilibili cover thumbnail suffix strip & title cleaning
        val biliHtml = """<meta property="og:title" content="🍄我吃醋了🍄_哔哩哔哩_bilibili"><meta property="og:image" content="//i0.hdslb.com/bfs/archive/abc123.jpg@100w_100h_1c.png">"""
        assertEquals("🍄我吃醋了🍄", CardImageStore.extractPageTitle(biliHtml, "www.bilibili.com"))
        assertEquals("//i0.hdslb.com/bfs/archive/abc123.jpg", CardImageStore.extractCoverImageUrl(biliHtml, "www.bilibili.com"))
    }

    @Test
    fun v373PolishCoversWebDavQueryUrlAppleYoutubeTitlesAndTransitTagLostRethrow() {
        // 1. L-1: WebDavSyncManager.normalizeBackupUrlPath preserves query parameters and strips fragments
        assertEquals("https://dav.example.com/nfcvault/nfcvault_backup.enc", WebDavSyncManager.normalizeBackupUrlPath("https://dav.example.com/nfcvault/"))
        assertEquals("https://dav.example.com/custom.enc", WebDavSyncManager.normalizeBackupUrlPath("https://dav.example.com/custom.enc"))
        assertEquals(
            "https://dav.example.com/nfcvault/nfcvault_backup.enc?token=abc",
            WebDavSyncManager.normalizeBackupUrlPath("https://dav.example.com/nfcvault/?token=abc#frag")
        )
        assertEquals(
            "https://dav.example.com/custom.enc?v=2",
            WebDavSyncManager.normalizeBackupUrlPath("https://dav.example.com/custom.enc?v=2")
        )

        // 2. P2-1 + Platform polish: Apple Music & YouTube title cleaning, Spotify extended paths & short-link upgrade
        assertEquals("水星", CardImageStore.cleanMediaTitle("\u200E水星 - Song by Lovely Summer Chan - Apple Music", "music.apple.com"))
        assertEquals("Never Gonna Give You Up", CardImageStore.cleanMediaTitle("Never Gonna Give You Up - YouTube", "www.youtube.com"))
        assertEquals("https://spotify.link/abc123", CardImageStore.upgradeTrustedMediaUrl("http://spotify.link/abc123"))
        assertEquals("https://open.spotify.com/episode/4rOoJ6Egrf8K2IrywzwOMk", CardImageStore.extractCanonicalSpotifyUrl("https://open.spotify.com/episode/4rOoJ6Egrf8K2IrywzwOMk?si=1"))
        assertEquals("https://open.spotify.com/artist/06HL4z0CvFAxyc27GXpf02", CardImageStore.extractCanonicalSpotifyUrl("https://open.spotify.com/artist/06HL4z0CvFAxyc27GXpf02"))

        // 3. P2-4: TransitCardReader.transceiveSmartWith still safely returns null on non-TagLost IOException (TagLostException rethrow verified structurally & without stubbed Android constructors)
        assertNull(
            TransitCardReader.transceiveSmartWith(
                send = { throw java.io.IOException("transient transceive error") },
                cmd = byteArrayOf(0x00, 0xA4.toByte(), 0x04, 0x00, 0x00),
            )
        )
    }

    @Test
    fun v374AuditHardeningCoversNtagEmptyPwdRawApduBoundsAndVaultArchiveEarlyJpgValidation() {
        // 1. P2-2: NtagHardwareEngine.validateVerifyPasswordInput rejects blank & invalid password
        assertNotNull(NtagHardwareEngine.validateVerifyPasswordInput(""))
        assertNotNull(NtagHardwareEngine.validateVerifyPasswordInput("   "))
        assertNotNull(NtagHardwareEngine.validateVerifyPasswordInput("1234"))
        assertNull(NtagHardwareEngine.validateVerifyPasswordInput("12345678"))
        assertNull(NtagHardwareEngine.validateVerifyPasswordInput("AA BB CC DD"))

        // 2. P2-3: RawApduEngine script parsing, count cap, and accurate top-level ok aggregation
        val many = (1..65).joinToString("\n") { "00 A4 04 00 00" }
        assertEquals(65, RawApduEngine.parseScriptLines(many).size)
        assertEquals(64, RawApduEngine.MAX_SCRIPT_COMMANDS)
        val allFail = JSONArray()
            .put(JSONObject().put("ok", false).put("tx", "00 A4"))
            .put(JSONObject().put("ok", false).put("tx", "00 B0"))
        val (failOk, failMsg) = RawApduEngine.summarizeCommandResults("ISO-DEP APDU", allFail)
        assertFalse("All-failed APDU batch must return ok=false", failOk)
        assertTrue(failMsg.contains("0/2"))
        val partial = JSONArray()
            .put(JSONObject().put("ok", true).put("tx", "00 A4"))
            .put(JSONObject().put("ok", false).put("tx", "00 B0"))
        val (partOk, partMsg) = RawApduEngine.summarizeCommandResults("ISO-DEP APDU", partial)
        assertTrue(partOk)
        assertTrue(partMsg.contains("1/2"))

        // 3. P2-5: Envelope.seal rejects empty password & VaultArchive rejects non-JPEG _jpg during preview validation
        try {
            Envelope.seal(CharArray(0), "[]".toByteArray(Charsets.UTF_8))
            fail("Envelope.seal must reject empty password")
        } catch (_: IllegalArgumentException) {
            // expected
        }
        val badJpgCard = JSONObject()
            .put("id", "c_bad_jpg")
            .put("name", "Bad Image Card")
            .put("_jpg", java.util.Base64.getEncoder().encodeToString("NOT_A_JPEG_BYTES".toByteArray(Charsets.UTF_8)))
        try {
            VaultArchive.validateBackupCardObject(badJpgCard)
            fail("Non-JPEG _jpg must be rejected during preview validation")
        } catch (_: IllegalArgumentException) {
            // expected
        }
        val validJpgCard = JSONObject()
            .put("id", "c_ok_jpg")
            .put("name", "Valid Image Card")
            .put("_jpg", java.util.Base64.getEncoder().encodeToString(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte())))
        VaultArchive.validateBackupCardObject(validJpgCard)
    }

    @Test
    fun v375MediaTitleCleansNestedGuillemetOstNotesWhilePreservingSubtitlesAndBilibili() {
        assertEquals("雨爱", CardImageStore.cleanMediaTitle("雨爱 (电视剧《海派甜心》片尾曲)", "music.163.com"))
        assertEquals("兰亭序", CardImageStore.cleanMediaTitle("兰亭序（电影《满城尽带黄金甲》插曲） - 网易云音乐", "music.163.com"))
        assertEquals("雨爱", CardImageStore.cleanMediaTitle("雨爱 (电视剧《海派甜心》片尾曲) - QQ音乐-千万正版音乐", "y.qq.com"))
        assertEquals("水星 (Suisei)", CardImageStore.cleanMediaTitle("水星 (Suisei) - 网易云音乐", "music.163.com"))
        assertEquals("【怀旧】重温《仙剑奇侠传》经典OST", CardImageStore.cleanMediaTitle("【怀旧】重温《仙剑奇侠传》经典OST - 歌单 - 网易云音乐", "music.163.com"))
        assertEquals(
            "【蓝光】高桥优《ヤキモチ》神曲MV完整版(《起风了》日语原版)",
            CardImageStore.cleanMediaTitle("【蓝光】高桥优《ヤキモチ》神曲MV完整版(《起风了》日语原版)_哔哩哔哩_bilibili", "www.bilibili.com")
        )
    }
}
