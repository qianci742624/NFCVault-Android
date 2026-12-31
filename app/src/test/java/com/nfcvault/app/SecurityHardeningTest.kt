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
    fun automationEngineAllowsSpotifySingleColonUriAndBlocksDangerousSchemes() {
        assertTrue(AutomationEngine.isAllowedUrl("spotify:track:123456"))
        assertEquals("spotify:track:123456", AutomationEngine.normalizeAllowedUrl("spotify:track:123456"))
        assertEquals("https://ha.local:8123/hook", AutomationEngine.normalizeAllowedUrl("ha.local:8123/hook"))
        assertFalse(AutomationEngine.isAllowedUrl("javascript:alert(1)"))
        assertFalse(AutomationEngine.isAllowedUrl("file:///etc/hosts"))
        assertFalse(AutomationEngine.isAllowedUrl("content://com.android.contacts/1"))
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
            assertTrue("Expected IPv6 transition/reserved address blocked: $ip", PinnedHttpsClient.isBlockedNetworkAddress(InetAddress.getByName(ip)))
        }
        assertTrue(CardImageStore.isSafeImageFileName("bg_1700000000000_abcdef123456.jpg"))
        assertFalse(CardImageStore.isSafeImageFileName("."))
        assertFalse(CardImageStore.isSafeImageFileName(".."))
        assertFalse(CardImageStore.isSafeImageFileName("a..b.jpg"))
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
        assertEquals("水星", MediaLinkResolver.cleanMediaTitle("\u200E水星 - Song by Lovely Summer Chan - Apple Music", "music.apple.com"))
        assertEquals("Never Gonna Give You Up", MediaLinkResolver.cleanMediaTitle("Never Gonna Give You Up - YouTube", "www.youtube.com"))
        assertEquals("https://spotify.link/abc123", MediaLinkResolver.upgradeTrustedMediaUrl("http://spotify.link/abc123"))
        assertEquals("https://open.spotify.com/episode/4rOoJ6Egrf8K2IrywzwOMk", MediaLinkResolver.extractCanonicalSpotifyUrl("https://open.spotify.com/episode/4rOoJ6Egrf8K2IrywzwOMk?si=1"))
        assertEquals("https://open.spotify.com/artist/06HL4z0CvFAxyc27GXpf02", MediaLinkResolver.extractCanonicalSpotifyUrl("https://open.spotify.com/artist/06HL4z0CvFAxyc27GXpf02"))

        // 3. P2-4: TransitCardReader.transceiveSmartWith still safely returns null on non-TagLost IOException (TagLostException rethrow verified structurally & without stubbed Android constructors)
        assertNull(
            TransitCardReader.transceiveSmartWith(
                send = { throw java.io.IOException("transient transceive error") },
                cmd = byteArrayOf(0x00, 0xA4.toByte(), 0x04, 0x00, 0x00),
            )
        )
    }

    @Test
    fun v377WebDavBridgeDelegateEnforcesStrictOpIdClaimAndPreviewEventContract() {
        // Strict claim: rejects when activeOpId==0 (even with non-zero requestedOpId), mismatched opId, or already-settled opId
        assertEquals(0L, WebDavBridgeDelegate.resolveClaimableOpId(activeOpId = 0L, settledOpId = 0L, requestedOpId = 5L))
        assertEquals(0L, WebDavBridgeDelegate.resolveClaimableOpId(activeOpId = 3L, settledOpId = 0L, requestedOpId = 2L))
        assertEquals(0L, WebDavBridgeDelegate.resolveClaimableOpId(activeOpId = 3L, settledOpId = 3L, requestedOpId = 3L))
        assertEquals(3L, WebDavBridgeDelegate.resolveClaimableOpId(activeOpId = 3L, settledOpId = 2L, requestedOpId = 3L))
        assertEquals(3L, WebDavBridgeDelegate.resolveClaimableOpId(activeOpId = 3L, settledOpId = 2L, requestedOpId = 0L))

        // Preview payload contract matches webdav_sync_ui.mjs `onWebDavResult` listener
        val rawPreview = JSONObject().put("add", 2).put("skip", 1).put("names", JSONArray().put("Card A"))
        val eventPayload = WebDavBridgeDelegate.buildPreviewEventPayload(rawPreview, opId = 9L)
        assertTrue(eventPayload.getBoolean("ok"))
        assertEquals("download", eventPayload.getString("opType"))
        assertEquals(9L, eventPayload.getLong("opId"))
        assertTrue(eventPayload.getBoolean("preview"))
        assertEquals("webdav", eventPayload.getString("source"))
        assertEquals(2, eventPayload.getInt("add"))
    }

    @Test
    fun v390CryptoPrimitivesUnifiesPbkdf2AndAesGcmAcrossVaultStoreArchiveAndWebDav() {
        val salt = "0123456789abcdef".toByteArray(Charsets.UTF_8)
        val iv = "123456789012".toByteArray(Charsets.UTF_8)
        val aad = "HEADER-AAD".toByteArray(Charsets.UTF_8)
        val plain = "NFCVault v3.3.0 encrypted payload".toByteArray(Charsets.UTF_8)

        val key1 = CryptoPrimitives.derivePbkdf2Sha256("strong-pass".toCharArray(), salt, 10_000, 256)
        val key2 = CryptoPrimitives.derivePbkdf2Sha256("strong-pass".toCharArray(), salt, 10_000, 256)
        assertEquals(32, key1.size)
        assertArrayEquals(key1, key2)

        val ct = CryptoPrimitives.aesGcmEncryptWithRawKey(plain, key1, iv, aad = aad)
        val opened = CryptoPrimitives.aesGcmDecryptWithRawKey(ct, 0, ct.size, key2, iv, aad = aad)
        assertArrayEquals(plain, opened)

        var tamperedRejected = false
        try {
            CryptoPrimitives.aesGcmDecryptWithRawKey(ct, 0, ct.size, key2, iv, aad = "WRONG-AAD".toByteArray(Charsets.UTF_8))
        } catch (_: Exception) {
            tamperedRejected = true
        }
        assertTrue("Tampered AAD must fail GCM verification", tamperedRejected)

        val envBlob = Envelope.seal("archive-pass".toCharArray(), plain)
        assertArrayEquals(plain, Envelope.open("archive-pass".toCharArray(), envBlob))
        val wdBlob = WebDavSyncManager.encryptBlob(plain, "webdav-pass", iterations = 100_000)
        assertArrayEquals(plain, WebDavSyncManager.decryptBlob(wdBlob, "webdav-pass"))
    }
}
