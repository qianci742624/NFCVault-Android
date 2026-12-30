package com.nfcvault.app

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.net.InetAddress
import java.net.URL


class MediaAndNetworkHardeningTest {

    @Test
    fun readBoundedExactlyAcceptsUpToLimitAndRejectsOversizedWithoutPartialReturn() {
        val exact = ByteArray(1024) { (it and 0xFF).toByte() }
        val okBytes = PinnedHttpsClient.readBoundedExactly(ByteArrayInputStream(exact), 1024)
        assertArrayEquals(exact, okBytes)

        val oversized = ByteArray(1025) { 0x41 }
        try {
            PinnedHttpsClient.readBoundedExactly(ByteArrayInputStream(oversized), 1024)
            fail("Expected OversizedPayloadException when stream exceeds maxBytes")
        } catch (expected: PinnedHttpsClient.OversizedPayloadException) {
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
            assertTrue("Expected $ip to be blocked", PinnedHttpsClient.isBlockedNetworkAddress(addr))
        }

        // IPv4-mapped IPv6 loopback (construct raw 16 bytes so InetAddress keeps Inet6Address)
        val mappedLoopback = InetAddress.getByAddress(
            byteArrayOf(
                0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
                0xFF.toByte(), 0xFF.toByte(),
                127, 0, 0, 1
            )
        )
        assertTrue(PinnedHttpsClient.isBlockedNetworkAddress(mappedLoopback))

        val publicAddr = InetAddress.getByAddress("rebind.example", byteArrayOf(93.toByte(), 184.toByte(), 216.toByte(), 34))
        assertFalse(PinnedHttpsClient.isBlockedNetworkAddress(publicAddr))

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

        val target = PinnedHttpsClient.resolveSafeTarget("https://rebind.example/cover.jpg", rebindingResolver)
        assertNotNull(target)
        val pinnedUrl = PinnedHttpsClient.buildPinnedUrl(target!!.url, target.addresses.first())
        assertEquals("93.184.216.34", pinnedUrl.host)
        assertEquals("/cover.jpg", pinnedUrl.file)

        // Even if DNS rebinds on second lookup, pinnedUrl already targets literal IP (no DNS lookup)
        // and a redirect / second hop resolution against rebindingResolver is rejected:
        assertNull(PinnedHttpsClient.resolveSafeTarget("https://rebind.example/redirected.jpg", rebindingResolver))

        // Non-HTTPS, userInfo, and non-443 ports must be rejected
        assertNull(PinnedHttpsClient.resolveSafeTarget("http://example.com/a.jpg") { arrayOf(publicAddr) })
        assertNull(PinnedHttpsClient.resolveSafeTarget("https://user@example.com/a.jpg") { arrayOf(publicAddr) })
        assertNull(PinnedHttpsClient.resolveSafeTarget("https://example.com:8443/a.jpg") { arrayOf(publicAddr) })

        // Defense-in-depth: even if openPinnedHttpsConnection were given a blocked IP directly,
        // the underlying PinnedHostSSLSocket must throw SecurityException before TLS handshake/HTTP I/O
        val loopback = InetAddress.getByName("127.0.0.1")
        val conn = PinnedHttpsClient.openPinnedHttpsConnection(target, loopback)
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
    fun cardImageStoreConfigurePinnedSslParametersHandlesPublicIpAndIdn() {
        val ipParams = javax.net.ssl.SSLParameters()
        PinnedHttpsClient.configurePinnedSslParameters(ipParams, "93.184.216.34")
        assertTrue("IP literal must not set SNIHostName", ipParams.serverNames.isNullOrEmpty())
        assertEquals("HTTPS", ipParams.endpointIdentificationAlgorithm)

        val idnParams = javax.net.ssl.SSLParameters()
        PinnedHttpsClient.configurePinnedSslParameters(idnParams, "例子.测试")
        assertEquals(1, idnParams.serverNames?.size ?: 0)
        assertEquals("xn--fsqu00a.xn--0zwm56d", (idnParams.serverNames?.first() as javax.net.ssl.SNIHostName).asciiName)
    }

    @Test
    fun cardImageStoreResolvesRelativeOgUrlAndConfiguresAlpnBySdkInt() {
        val page = URL("https://music.example.com/album/123")
        assertEquals("https://music.example.com/covers/a.jpg", MediaLinkResolver.resolveOgImageUrl(page, "/covers/a.jpg"))
        assertEquals("https://music.example.com/album/thumb.png", MediaLinkResolver.resolveOgImageUrl(page, "thumb.png"))
        assertEquals("https://cdn.example.com/x.jpg", MediaLinkResolver.resolveOgImageUrl(page, "//cdn.example.com/x.jpg"))
        assertNull("HTTP downgrade in OG image must be blocked", MediaLinkResolver.resolveOgImageUrl(page, "http://cdn.example.com/x.jpg"))

        val qParams = javax.net.ssl.SSLParameters()
        PinnedHttpsClient.configurePinnedSslParameters(qParams, "example.com", sdkInt = 29)
        assertArrayEquals(arrayOf("http/1.1"), qParams.applicationProtocols)

        val preQParams = javax.net.ssl.SSLParameters()
        PinnedHttpsClient.configurePinnedSslParameters(preQParams, "example.com", sdkInt = 28)
        assertTrue(preQParams.applicationProtocols.isEmpty())
    }

    @Test
    fun v372MediaMetadataExtractionHandlesNetEaseQqSpotifyBilibiliAndPreservesSsrfHttpBlock() {
        // 1. Trusted media HTTP->HTTPS upgrade works ONLY for official media/CDN domains, never arbitrary hosts
        assertEquals("https://p1.music.126.net/abc.jpg", MediaLinkResolver.resolveOgImageUrl(URL("https://music.163.com/song?id=1"), "http://p1.music.126.net/abc.jpg"))
        assertEquals("https://y.gtimg.cn/music/photo_new/T002R500x500M000abc.jpg", MediaLinkResolver.resolveOgImageUrl(URL("https://y.qq.com/"), "http://y.gtimg.cn/music/photo_new/T002R500x500M000abc.jpg"))
        assertEquals("https://i0.hdslb.com/bfs/archive/x.jpg", MediaLinkResolver.resolveOgImageUrl(URL("https://www.bilibili.com/"), "http://i0.hdslb.com/bfs/archive/x.jpg"))
        assertNull("Untrusted HTTP OG image must remain blocked", MediaLinkResolver.resolveOgImageUrl(URL("https://music.163.com/"), "http://evil.example.com/a.jpg"))
        assertEquals("http://evil.example.com/a", MediaLinkResolver.upgradeTrustedMediaUrl("http://evil.example.com/a"))
        assertEquals("https://y.music.163.com/m/song?id=404465743", MediaLinkResolver.upgradeTrustedMediaUrl("http://y.music.163.com/m/song?id=404465743"))

        // 2. Spotify canonical URL + title cleaning
        assertEquals(
            "https://open.spotify.com/track/4PNii2qmrTZD0fzQ7gr0UT",
            MediaLinkResolver.extractCanonicalSpotifyUrl("https://open.spotify.com/track/4PNii2qmrTZD0fzQ7gr0UT?sci=spotify%3Acard-config%3Aabc")
        )
        assertEquals("水星", MediaLinkResolver.cleanMediaTitle("水星 - song and lyrics by Lovely Summer Chan | Spotify", "open.spotify.com"))

        // 3. NetEase ID extraction, JSON-LD / song detail parsing, and title cleaning
        assertEquals("song" to "404465743", MediaLinkResolver.extractNetEaseMediaId("https://y.music.163.com/m/song?id=404465743&uct2=abc"))
        assertEquals("playlist" to "987654", MediaLinkResolver.extractNetEaseMediaId("https://music.163.com/playlist/987654"))
        val neJson = """{"songs":[{"name":"水星 (Suisei)","album":{"picUrl":"http://p2.music.126.net/cover123.jpg"}}]}"""
        val (neTitle, nePic) = MediaLinkResolver.parseNetEaseSongDetailJson(neJson)
        assertEquals("水星 (Suisei)", neTitle)
        assertEquals("http://p2.music.126.net/cover123.jpg", nePic)
        assertEquals(
            "http://p1.music.126.net/ld.jpg",
            MediaLinkResolver.extractCoverImageUrl("""<script type="application/ld+json">{"images":["http:\/\/p1.music.126.net\/ld.jpg"]}</script>""", "music.163.com")
        )

        // 4. QQ Music ID & album cover extraction
        val qqHtml = """<script>window.__ssrFirstPageData__={"songmid":"0039MnYb0qxYhV","songid":102065756,"albummid":"002Neh8l0uciQZ"};</script><title>雨爱 - QQ音乐-千万正版音乐</title>"""
        assertEquals("0039MnYb0qxYhV" to "102065756", MediaLinkResolver.extractQqMusicIds("https://c6.y.qq.com/base/fcgi-bin/u?__=sumYVbg4Uf7z", qqHtml))
        assertEquals("https://y.gtimg.cn/music/photo_new/T002R500x500M000002Neh8l0uciQZ.jpg", MediaLinkResolver.extractQqAlbumCoverUrl(qqHtml))
        assertEquals("雨爱", MediaLinkResolver.extractPageTitle(qqHtml, "y.qq.com"))

        // 5. Bilibili cover thumbnail suffix strip & title cleaning
        val biliHtml = """<meta property="og:title" content="🍄我吃醋了🍄_哔哩哔哩_bilibili"><meta property="og:image" content="//i0.hdslb.com/bfs/archive/abc123.jpg@100w_100h_1c.png">"""
        assertEquals("🍄我吃醋了🍄", MediaLinkResolver.extractPageTitle(biliHtml, "www.bilibili.com"))
        assertEquals("//i0.hdslb.com/bfs/archive/abc123.jpg", MediaLinkResolver.extractCoverImageUrl(biliHtml, "www.bilibili.com"))
    }

    @Test
    fun v375MediaTitleCleansNestedGuillemetOstNotesWhilePreservingSubtitlesAndBilibili() {
        assertEquals("雨爱", MediaLinkResolver.cleanMediaTitle("雨爱 (电视剧《海派甜心》片尾曲)", "music.163.com"))
        assertEquals("兰亭序", MediaLinkResolver.cleanMediaTitle("兰亭序（电影《满城尽带黄金甲》插曲） - 网易云音乐", "music.163.com"))
        assertEquals("雨爱", MediaLinkResolver.cleanMediaTitle("雨爱 (电视剧《海派甜心》片尾曲) - QQ音乐-千万正版音乐", "y.qq.com"))
        assertEquals("水星 (Suisei)", MediaLinkResolver.cleanMediaTitle("水星 (Suisei) - 网易云音乐", "music.163.com"))
        assertEquals("【怀旧】重温《仙剑奇侠传》经典OST", MediaLinkResolver.cleanMediaTitle("【怀旧】重温《仙剑奇侠传》经典OST - 歌单 - 网易云音乐", "music.163.com"))
        assertEquals(
            "【蓝光】高桥优《ヤキモチ》神曲MV完整版(《起风了》日语原版)",
            MediaLinkResolver.cleanMediaTitle("【蓝光】高桥优《ヤキモチ》神曲MV完整版(《起风了》日语原版)_哔哩哔哩_bilibili", "www.bilibili.com")
        )
    }

    @Test
    fun v376PinnedHttpsClientAndMediaLinkResolverSeparation() {
        assertTrue(MediaLinkResolver.matchesDomain("maps.google.com", "google.com"))
        assertTrue(MediaLinkResolver.matchesDomain("music.163.com.", "music.163.com"))
        assertFalse(MediaLinkResolver.matchesDomain("evilgoogle.com", "google.com"))
        assertTrue(CardImageStore.isSafeImageFileName("bg_valid_123.jpg"))
        assertFalse(CardImageStore.isSafeImageFileName("../escape.jpg"))
        assertTrue(PinnedHttpsClient.isBlockedNetworkAddress(InetAddress.getByName("127.0.0.1")))
    }

    @Test
    fun v377MediaResolverAndPinnedHttpsHardeningCoversFragmentUserInfoHtmlFallbackIcoAndAmpOrder() {
        // 1. P1-2: upgradeTrustedMediaUrl preserves #fragment & P2-1 rejects userInfo
        assertEquals(
            "https://music.163.com/#/song?id=123456",
            MediaLinkResolver.upgradeTrustedMediaUrl("http://music.163.com/#/song?id=123456")
        )
        assertEquals(
            "http://attacker@music.163.com/song?id=123456",
            MediaLinkResolver.upgradeTrustedMediaUrl("http://attacker@music.163.com/song?id=123456")
        )

        // 2. P1-2 + P2-4: NetEase HTML scan forbids generic [?&]id= fallback & preserves program type
        val noisyHtml = """<nav><a href="/discover/playlist">playlist</a></nav><script>var x="?id=999999";</script>"""
        assertNull(
            "Full HTML without explicit NetEase path must not guess random playlist ID",
            MediaLinkResolver.extractNetEaseMediaId(noisyHtml, allowGenericFallback = false)
        )
        assertEquals("program" to "25123456", MediaLinkResolver.extractNetEaseMediaId("https://music.163.com/program?id=25123456"))

        // 3. P3: .ico extension filter does not falsely reject .icon paths; decodeHtmlEntities decodes &amp; last
        val iconHtml = """<meta property="og:image" content="https://cdn.example.com/a.icon.jpg">"""
        assertEquals("https://cdn.example.com/a.icon.jpg", MediaLinkResolver.extractCoverImageUrl(iconHtml, "example.com"))
        val faviconHtml = """<meta property="og:image" content="https://cdn.example.com/favicon.ico?v=1">"""
        assertNull(MediaLinkResolver.extractCoverImageUrl(faviconHtml, "example.com"))
        assertEquals("&lt;b&gt; & ok", MediaLinkResolver.decodeHtmlEntities("&amp;lt;b&amp;gt; &amp; ok"))

        // 4. P3: PinnedHttpsClient blocks newly added IPv4/IPv6 special-use ranges
        for (ip in listOf("192.88.99.1", "100::1", "2001:2::1", "2001:10::1", "2001:20::1")) {
            assertTrue("Expected special-use IP $ip blocked", PinnedHttpsClient.isBlockedNetworkAddress(InetAddress.getByName(ip)))
        }
    }
}
