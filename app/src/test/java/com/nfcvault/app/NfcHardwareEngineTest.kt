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
import java.net.URL


class NfcHardwareEngineTest {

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
    fun v376HexUtilsAndVaultStoreCardLookupDeduplication() {
        assertEquals("0A1B2C", HexUtils.parseStrictHex("0a:1b-2c"))
        assertNull(HexUtils.parseStrictHex("0A1"))
        assertNull(HexUtils.parseStrictHex("0A GG"))
        assertArrayEquals(byteArrayOf(0x0A, 0x1B, 0x2C), HexUtils.hexToBytesOrNull("0A 1B 2C"))
        assertNull(HexUtils.parseFixedHex("1234", 4))
        assertArrayEquals(byteArrayOf(0x12, 0x34, 0x56, 0x78), HexUtils.parseFixedHex("12:34:56:78", 4))
        assertEquals("0A:1B:2C", HexUtils.bytesToHex(byteArrayOf(0x0A, 0x1B, 0x2C), ":"))
        val failObj = HexUtils.failJson("bad state")
        assertFalse(failObj.getBoolean("ok"))
        assertEquals("bad state", failObj.getString("message"))

        val cardsJson = """[{"id":"c1","name":"Alpha"},{"id":"c2","name":"Beta"}]"""
        assertEquals("Beta", VaultStore.findCardByIdInJson(cardsJson, "c2")?.optString("name"))
        assertNull(VaultStore.findCardByIdInJson(cardsJson, "missing"))
        assertNull(VaultStore.findCardByIdInJson("not-json", "c1"))
    }

    @Test
    fun v377HexUtilsRejectsControlCharsAndRepeatedSeparatorsIdenticallyToNdefHceService() {
        assertNull(HexUtils.parseStrictHex("0A::1B"))
        assertNull(HexUtils.parseStrictHex("0A--1B"))
        assertNull(HexUtils.parseStrictHex(":0A:1B"))
        assertNull(HexUtils.parseStrictHex("0A\t1B"))
        assertNull(HexUtils.parseStrictHex("0A\n1B"))
        assertNull(HexUtils.parseStrictHex("0A:-1B"))
        assertNull(HexUtils.parseStrictHex("0A : 1B"))
        assertEquals("00A4040000", HexUtils.parseStrictHex("00 A4  04 00 00"))
        assertEquals("0A1B2C", HexUtils.parseStrictHex("0A:1B:2C"))
        assertEquals(HexUtils.parseStrictHex("0A 1B"), NdefHceService.parseStrictHexBytesString("0A 1B"))
        assertNull(NdefHceService.parseStrictHexBytesString("0A::1B"))
    }

    @Test
    fun v381HceType4Version1CcFileAndRawApduStatusWordEvaluation() {
        // 1. Type 4 Tag v1.0 (AID D2760000850100) must return Mapping Version 0x10; v2.0 returns 0x20
        val ccV1 = NdefHceService.resolveCcFileForVersion(NdefHceService.T4T_VERSION_1_0)
        val ccV2 = NdefHceService.resolveCcFileForVersion(NdefHceService.T4T_VERSION_2_0)
        assertEquals(15, ccV1.size)
        assertEquals(15, ccV2.size)
        assertEquals(0x10.toByte(), ccV1[2])
        assertEquals(0x20.toByte(), ccV2[2])
        // File ID E1 04 & Read-Only write access FF remain intact in both versions
        assertEquals(0xE1.toByte(), ccV1[9])
        assertEquals(0x04.toByte(), ccV1[10])
        assertEquals(0xFF.toByte(), ccV1[14])

        // 2. RawApduEngine SW evaluation: 9000 & 61xx/62xx/63xx succeed; 6A82 / 6F00 fail summary
        assertTrue(RawApduEngine.isSuccessStatusWord("9000"))
        assertTrue(RawApduEngine.isSuccessStatusWord("6110"))
        assertTrue(RawApduEngine.isSuccessStatusWord("6283"))
        assertTrue(RawApduEngine.isSuccessStatusWord("63C2"))
        assertFalse(RawApduEngine.isSuccessStatusWord("6A82"))
        assertFalse(RawApduEngine.isSuccessStatusWord("6F00"))
        assertFalse(RawApduEngine.isSuccessStatusWord(""))

        val swErrorsOnly = JSONArray()
            .put(JSONObject().put("ok", true).put("sw", "6A82").put("swOk", false))
            .put(JSONObject().put("ok", true).put("sw", "6F00").put("swOk", false))
        val (errOk, errMsg) = RawApduEngine.summarizeCommandResults("ISO-DEP APDU", swErrorsOnly)
        assertFalse("ISO-DEP batch with only 6A82/6F00 must report ok=false", errOk)
        assertTrue(errMsg.contains("0/2"))

        val mixedSw = JSONArray()
            .put(JSONObject().put("ok", true).put("sw", "9000").put("swOk", true))
            .put(JSONObject().put("ok", true).put("sw", "6A82").put("swOk", false))
        val (mixOk, mixMsg) = RawApduEngine.summarizeCommandResults("ISO-DEP APDU", mixedSw)
        assertTrue(mixOk)
        assertTrue(mixMsg.contains("1/2"))
    }

    @Test
    fun v391SkipNdefRoutingPolicyAndDirectTelSmsUriParser() {
        // 1. Reader-mode FLAG_READER_SKIP_NDEF_CHECK selective routing
        assertTrue(NfcSessionController.shouldSkipNdefCheck(NfcSessionController.MODE_READ, NfcSessionController.SCAN_PURPOSE_READ_UID, ""))
        assertFalse(NfcSessionController.shouldSkipNdefCheck(NfcSessionController.MODE_READ, NfcSessionController.SCAN_PURPOSE_READ, ""))
        assertFalse(NfcSessionController.shouldSkipNdefCheck(NfcSessionController.MODE_WRITE, "", ""))
        assertFalse(NfcSessionController.shouldSkipNdefCheck(NfcSessionController.MODE_PRO_TOOL, "", "tag_checkup"))
        assertTrue(NfcSessionController.shouldSkipNdefCheck(NfcSessionController.MODE_PRO_TOOL, "", "m1_read"))
        assertTrue(NfcSessionController.shouldSkipNdefCheck(NfcSessionController.MODE_PRO_TOOL, "", "m1_write_cuid"))
        assertTrue(NfcSessionController.shouldSkipNdefCheck(NfcSessionController.MODE_PRO_TOOL, "", "ntag_dump"))
        assertTrue(NfcSessionController.shouldSkipNdefCheck(NfcSessionController.MODE_PRO_TOOL, "", "raw_apdu"))
        assertTrue(NfcSessionController.shouldSkipNdefCheck(NfcSessionController.MODE_PRO_TOOL, "", "transit_read"))
        assertTrue(NfcSessionController.shouldSkipNdefCheck(NfcSessionController.MODE_PRO_TOOL, "", "uid_auto"))

        // 2. Direct tel / sms / smsto URI parsing & safety rejection
        val telSpec = NdefDirectTriggerActivity.parseDirectCommUri("tel:+8613888888888")
        assertNotNull(telSpec)
        assertEquals(NdefDirectTriggerActivity.ACTION_DIAL_SPEC, telSpec?.action)
        assertEquals("+8613888888888", telSpec?.number)
        assertEquals("", telSpec?.smsBody)

        val smsSpec = NdefDirectTriggerActivity.parseDirectCommUri("sms:13888888888?body=%E6%88%91%E6%83%B3%E4%BD%A0%E4%BA%86%2B1")
        assertNotNull(smsSpec)
        assertEquals(NdefDirectTriggerActivity.ACTION_SMS_SPEC, smsSpec?.action)
        assertEquals("13888888888", smsSpec?.number)
        assertEquals("我想你了+1", smsSpec?.smsBody)

        val smstoLegacy = NdefDirectTriggerActivity.parseDirectCommUri("smsto:13888888888:Hello%20NFC")
        assertNotNull(smstoLegacy)
        assertEquals(NdefDirectTriggerActivity.ACTION_SMS_SPEC, smstoLegacy?.action)
        assertEquals("13888888888", smstoLegacy?.number)
        assertEquals("Hello NFC", smstoLegacy?.smsBody)

        // Reject unrelated or malformed URIs
        assertNull(NdefDirectTriggerActivity.parseDirectCommUri("https://example.com"))
        assertNull(NdefDirectTriggerActivity.parseDirectCommUri("javascript:alert(1)"))
        assertNull(NdefDirectTriggerActivity.parseDirectCommUri("tel:abc"))
        assertNull(NdefDirectTriggerActivity.parseDirectCommUri("sms:13888888888\nbody=evil"))
        assertNull(NdefDirectTriggerActivity.parseDirectCommUri("sms:"))
        assertTrue(UriSafetyPolicy.ALLOWED_SCHEMES.contains("smsto"))
    }

    @Test
    fun v393SemicolonSmsMultiRecipientAndAadBuilderCryptoConsolidation() {
        // 1. RFC 5724 semicolon SMS format (`sms:13888888888;body=...`)
        val semiSms = NdefDirectTriggerActivity.parseDirectCommUri("sms:13888888888;body=%E4%BD%A0%E5%A5%BD")
        assertNotNull(semiSms)
        assertEquals(NdefDirectTriggerActivity.ACTION_SMS_SPEC, semiSms?.action)
        assertEquals("13888888888", semiSms?.number)
        assertEquals("你好", semiSms?.smsBody)

        // 2. Multi-recipient comma-separated SMS
        val multiSms = NdefDirectTriggerActivity.parseDirectCommUri("sms:10086,10010?body=test")
        assertNotNull(multiSms)
        assertEquals("10086,10010", multiSms?.number)
        assertEquals("test", multiSms?.smsBody)

        // 3. CryptoPrimitives.aesGcmEncrypt with dynamic aadBuilder + VaultCardStorage roundtrip
        val key = javax.crypto.spec.SecretKeySpec(ByteArray(32) { (it + 7).toByte() }, "AES")
        val plain = "[{\"id\":\"c1\"}]".toByteArray(Charsets.UTF_8)
        val blob = VaultCardStorage.sealWithKey(plain, key)
        assertArrayEquals(plain, VaultCardStorage.openWithKey(blob, key))
    }

    @Test
    fun v400TransitCardReaderBankHelpersParsePbocLogsAndBalanceNote() {
        // Standard 45-byte PBOC offline transaction log: 26-12-31 14:30:00, amount 12.50 (000000001250), txType=0x00 (consume)
        val rawHex = "261231143000" + "000000001250" + "000000000000" + "0156" + "0156" + "00".repeat(20) + "00"
        val rec = HexUtils.hexToBytes(rawHex)
        val parsed = TransitCardReader.parsePbocLogRecord(rec, "¥")
        assertNotNull(parsed)
        assertEquals("闪付/消费", parsed?.optString("type"))
        assertEquals(false, parsed?.optBoolean("isTopUp"))
        assertEquals("-¥12.50", parsed?.optString("amount"))
        assertEquals("2026-12-31 14:30", parsed?.optString("time"))

        // Top-up txType=0x60
        val topUpRec = rec.copyOf()
        topUpRec[42] = 0x60.toByte()
        val topUp = TransitCardReader.parsePbocLogRecord(topUpRec, "¥")
        assertNotNull(topUp)
        assertEquals("圈存/充值", topUp?.optString("type"))
        assertEquals(true, topUp?.optBoolean("isTopUp"))
        assertEquals("+¥12.50", topUp?.optString("amount"))

        // Invalid month rejected
        val badRec = HexUtils.hexToBytes("261331143000" + "000000001250" + "00".repeat(31))
        assertNull(TransitCardReader.parsePbocLogRecord(badRec, "¥"))

        // Balance note formatting
        val activeNote = TransitCardReader.buildBankBalanceNote(1250L, 100000L, 50000L, "¥")
        assertTrue(activeNote.contains("芯片电子现金余额"))
        assertTrue(activeNote.contains("上限 ¥1000.00"))
        val emptyNote = TransitCardReader.buildBankBalanceNote(null, null, null, "¥")
        assertTrue(emptyNote.contains("未开通脱机电子现金"))
    }

    @Test
    fun v404RootUidEngineAppendsNxpCoreConfForLineageAndHardensAndroid17Reload() {
        // Xiaomi cmi / LineageOS 24.0 style config: has NXP_CORE_CONF_EXTN & NXP_NFC_CHIP, NO NXP_CORE_CONF
        val lineageNxpConf = """
            # LineageOS sm8250 NXP config
            NXP_NFC_CHIP=0x09
            NXP_CORE_CONF_EXTN={20, 02, 05, 01, A0, 0E, 01, 01}
        """.trimIndent()
        val logs = mutableListOf<String>()
        val uid = byteArrayOf(0x79, 0x09, 0xCD.toByte(), 0x2B)
        val patched = requireNotNull(
            RootUidEngine.patchNxpCoreConf(lineageNxpConf, uid, 0x08.toByte(), null, null, logs)
        ) { "Valid NXP config without NXP_CORE_CONF must safely auto-append block" }
        assertTrue(patched.contains("NXP_CORE_CONF={"))
        assertTrue(patched.contains("33, 04, 79, 09, CD, 2B"))
        assertTrue(patched.contains("32, 01, 08"))
        assertTrue(logs.any { it.contains("安全追加") })

        // Re-patching the appended output must cleanly replace LA_NFCID1 in-place
        val logs2 = mutableListOf<String>()
        val repatched = requireNotNull(
            RootUidEngine.patchNxpCoreConf(patched, byteArrayOf(0x04, 0xAA.toByte(), 0xBB.toByte(), 0xCC.toByte()), null, null, null, logs2)
        )
        assertTrue(repatched.contains("33, 04, 04, AA, BB, CC"))
        assertFalse(repatched.contains("79, 09, CD, 2B"))

        // Non-NXP generic libnfc-nci.conf must still be rejected
        val nciOnly = "APPL_TRACE_LEVEL=0xFF\nPROTOCOL_TRACE_LEVEL=0xFF\n# NXP_CORE_CONF={20,02,05,01,33,02,01,02}\n"
        val logs3 = mutableListOf<String>()
        assertNull(RootUidEngine.patchNxpCoreConf(nciOnly, uid, null, null, null, logs3))

        // Malformed / unclosed uncommented NXP_CORE_CONF must be rejected rather than appending a duplicate block
        val malformedConf = "NXP_NFC_CHIP=0x09\nNXP_CORE_CONF={20, 02, 05, 01, 33, 02, 01, 02\n"
        val logs4 = mutableListOf<String>()
        assertNull(RootUidEngine.patchNxpCoreConf(malformedConf, uid, null, null, null, logs4))
        assertTrue(logs4.any { it.contains("未闭合") })

        // Android 15-17 / LineageOS AIDL NFC reload script hardening
        val applyScript = RootUidEngine.buildApplyMountScript("'/vendor/etc/libnfc-nxp.conf'", "''", "'/tmp/s'", true, patched)
        assertTrue(applyScript.contains("cmd nfc enable"))
        assertTrue(applyScript.contains("android\\.hardware\\.nfc-service"))
        assertTrue(applyScript.contains("com\\.android\\.nfc"))
        val restoreScript = RootUidEngine.buildRestoreMountScript("'/vendor/etc/libnfc-nxp.conf'", true)
        assertTrue(restoreScript.contains("cmd nfc enable"))
        assertTrue(restoreScript.contains("android\\.hardware\\.nfc-service"))
    }
}
