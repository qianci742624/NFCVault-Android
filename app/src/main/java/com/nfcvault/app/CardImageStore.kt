package com.nfcvault.app

import java.io.ByteArrayInputStream
import java.net.IDN
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketOption
import java.net.SocketAddress
import java.net.URL
import java.util.UUID
import java.util.function.BiFunction
import javax.net.ssl.HandshakeCompletedListener
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLParameters
import javax.net.ssl.SSLSession
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Imports user-selected gallery photos, respects EXIF orientation, center-crops to
 * standard credit-card aspect ratio (1.586:1, 960x605), and persists as compact JPEGs
 * inside app-private storage (filesDir/card_bgs/) served via WebViewAssetLoader.
 */
class CardImageStore(private val context: Context) {

    private val bgDir: File = File(context.filesDir, "card_bgs").apply { mkdirs() }

    fun resolveSafeFile(fileName: String): File? {
        val clean = fileName.trim()
        if (!isSafeImageFileName(clean)) return null
        val file = File(bgDir, clean)
        return if (file.isFile) file else null
    }

    fun deleteImage(fileName: String): Boolean {
        val target = resolveSafeFile(fileName) ?: return false
        return try {
            target.delete()
        } catch (_: Exception) {
            false
        }
    }

    fun importFromUri(uri: Uri): String? {
        val resolver = context.contentResolver

        // 1. Read EXIF orientation if present
        val rotationDeg = try {
            resolver.openInputStream(uri)?.use { stream ->
                val exif = ExifInterface(stream)
                when (exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)) {
                    ExifInterface.ORIENTATION_ROTATE_90 -> 90f
                    ExifInterface.ORIENTATION_ROTATE_180 -> 180f
                    ExifInterface.ORIENTATION_ROTATE_270 -> 270f
                    else -> 0f
                }
            } ?: 0f
        } catch (_: Exception) {
            0f
        }

        // 2. Probe image bounds first to avoid OOM on 50MP/200MP phone photos
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        resolver.openInputStream(uri)?.use { stream ->
            BitmapFactory.decodeStream(stream, null, bounds)
        }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

        var sample = 1
        val maxOrig = max(bounds.outWidth, bounds.outHeight)
        while (maxOrig / (sample * 2) >= 1400) {
            sample *= 2
        }

        val decodeOpts = BitmapFactory.Options().apply {
            inSampleSize = sample
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }

        var decoded = resolver.openInputStream(uri)?.use { stream ->
            BitmapFactory.decodeStream(stream, null, decodeOpts)
        } ?: return null

        // 3. Apply EXIF rotation with guaranteed recycle on any exception
        return try {
            if (rotationDeg != 0f) {
                val matrix = Matrix().apply { postRotate(rotationDeg) }
                val rotated = Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, matrix, true)
                if (rotated !== decoded) {
                    decoded.recycle()
                    decoded = rotated
                }
            }
            cropScaleAndSaveBitmap(decoded)
        } catch (_: Throwable) {
            if (!decoded.isRecycled) decoded.recycle()
            null
        }
    }

    private fun cropScaleAndSaveBitmap(decoded: Bitmap): String? {
        val targetRatio = TARGET_WIDTH.toFloat() / TARGET_HEIGHT.toFloat()
        val srcW = decoded.width
        val srcH = decoded.height
        val srcRatio = srcW.toFloat() / srcH.toFloat()

        val cropW: Int
        val cropH: Int
        val cropX: Int
        val cropY: Int
        if (srcRatio > targetRatio) {
            cropH = srcH
            cropW = min(srcW, (srcH * targetRatio).roundToInt())
            cropX = (srcW - cropW) / 2
            cropY = 0
        } else {
            cropW = srcW
            cropH = min(srcH, (srcW / targetRatio).roundToInt())
            cropX = 0
            cropY = (srcH - cropH) / 2
        }

        val cropped = try {
            Bitmap.createBitmap(decoded, cropX, cropY, max(1, cropW), max(1, cropH))
        } catch (t: Throwable) {
            if (!decoded.isRecycled) decoded.recycle()
            throw t
        }
        if (cropped !== decoded && !decoded.isRecycled) decoded.recycle()

        val finalBmp = try {
            if (cropped.width > TARGET_WIDTH || cropped.height > TARGET_HEIGHT) {
                val scaled = Bitmap.createScaledBitmap(cropped, TARGET_WIDTH, TARGET_HEIGHT, true)
                if (scaled !== cropped && !cropped.isRecycled) cropped.recycle()
                scaled
            } else {
                cropped
            }
        } catch (t: Throwable) {
            if (!cropped.isRecycled) cropped.recycle()
            throw t
        }

        val fileName = "bg_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(12)}.jpg"
        val outFile = File(bgDir, fileName)
        return try {
            val compressed = FileOutputStream(outFile).use { fos ->
                val ok = finalBmp.compress(Bitmap.CompressFormat.JPEG, 86, fos)
                fos.flush()
                ok
            }
            if (!compressed || outFile.length() <= 0L) {
                outFile.delete()
                null
            } else {
                fileName
            }
        } catch (_: Exception) {
            outFile.delete()
            null
        } finally {
            finalBmp.recycle()
        }
    }

    fun fetchCoverFromUrl(rawUrl: String): Pair<String?, String> {
        val trimmed = rawUrl.trim()
        if (!trimmed.startsWith("https://", ignoreCase = true)) {
            return null to "仅支持 HTTPS 网址抓取封面"
        }
        return try {
            val (htmlBytes, contentType, finalPageUrl) = downloadBounded(trimmed, maxBytes = 1024 * 1024)
                ?: return null to "无法连接音乐平台页面"
            if (contentType.startsWith("image/", ignoreCase = true)) {
                val saved = importFromBytes(htmlBytes)
                return if (saved != null) saved to "" else null to "封面图片解码失败"
            }
            val html = String(htmlBytes, Charsets.UTF_8)
            val imgUrl = extractOgImageUrl(html) ?: return null to "页面未提供可公开读取的封面图"
            val resolvedUrl = resolveOgImageUrl(finalPageUrl, imgUrl)
                ?: return null to "仅支持 HTTPS 封面图地址"
            val (imgBytes, _, _) = downloadBounded(resolvedUrl, maxBytes = 4 * 1024 * 1024)
                ?: return null to "封面图下载失败或超时"
            val saved = importFromBytes(imgBytes)
            if (saved != null) saved to "" else null to "封面图格式不支持"
        } catch (e: OversizedPayloadException) {
            null to (e.message ?: "封面资源超过大小限制")
        } catch (e: Exception) {
            null to (e.message ?: "封面抓取失败")
        }
    }

    private fun extractOgImageUrl(html: String): String? {
        val patterns = listOf(
            Regex("""<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']""", RegexOption.IGNORE_CASE),
            Regex("""<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']""", RegexOption.IGNORE_CASE),
            Regex("""<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']""", RegexOption.IGNORE_CASE),
            Regex("""<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']""", RegexOption.IGNORE_CASE),
        )
        for (p in patterns) {
            val m = p.find(html)
            val url = m?.groupValues?.getOrNull(1)?.replace("&amp;", "&")?.trim()
            if (!url.isNullOrBlank()) return url
        }
        return null
    }

    private fun downloadBounded(urlStr: String, maxBytes: Int): Triple<ByteArray, String, URL>? {
        var target = resolveSafeTarget(urlStr) ?: return null
        for (hop in 0 until 4) {
            var nextTarget: ValidatedHttpsTarget? = null
            var lastConnectError: IOException? = null
            for (pinnedIp in target.addresses.take(3)) {
                val conn = openPinnedHttpsConnection(target, pinnedIp)
                try {
                    val code = conn.responseCode
                    if (code in setOf(301, 302, 303, 307, 308)) {
                        val loc = conn.getHeaderField("Location")?.trim() ?: return null
                        val nextUrl = URL(target.url, loc).toString()
                        // Resolve and validate once per redirect hop and reuse directly in next hop (no duplicate DNS lookup)
                        nextTarget = resolveSafeTarget(nextUrl) ?: return null
                        break
                    }
                    if (code !in 200..299) return null
                    val declaredLen = conn.contentLengthLong
                    if (declaredLen > maxBytes.toLong()) {
                        throw OversizedPayloadException("封面资源体积超过大小限制")
                    }
                    val ctype = conn.contentType ?: ""
                    val payload = conn.inputStream.use { input -> readBoundedExactly(input, maxBytes) }
                    return Triple(payload, ctype, target.url)
                } catch (e: OversizedPayloadException) {
                    throw e
                } catch (e: SecurityException) {
                    return null
                } catch (e: IOException) {
                    lastConnectError = e
                } finally {
                    conn.disconnect()
                }
            }
            if (nextTarget != null) {
                target = nextTarget
                continue
            }
            if (lastConnectError != null) return null
        }
        return null
    }

    private fun importFromBytes(bytes: ByteArray): String? {
        if (bytes.isEmpty()) return null
        val rotationDeg = try {
            ByteArrayInputStream(bytes).use { s ->
                val exif = ExifInterface(s)
                when (exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)) {
                    ExifInterface.ORIENTATION_ROTATE_90 -> 90f
                    ExifInterface.ORIENTATION_ROTATE_180 -> 180f
                    ExifInterface.ORIENTATION_ROTATE_270 -> 270f
                    else -> 0f
                }
            }
        } catch (_: Exception) {
            0f
        }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

        var sample = 1
        val maxOrig = max(bounds.outWidth, bounds.outHeight)
        while (maxOrig / (sample * 2) >= 1400) sample *= 2

        var decoded = BitmapFactory.decodeByteArray(
            bytes,
            0,
            bytes.size,
            BitmapFactory.Options().apply {
                inSampleSize = sample
                inPreferredConfig = Bitmap.Config.ARGB_8888
            }
        ) ?: return null
        return try {
            if (rotationDeg != 0f) {
                val matrix = Matrix().apply { postRotate(rotationDeg) }
                val rotated = Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, matrix, true)
                if (rotated !== decoded) {
                    decoded.recycle()
                    decoded = rotated
                }
            }
            cropScaleAndSaveBitmap(decoded)
        } catch (_: Throwable) {
            if (!decoded.isRecycled) decoded.recycle()
            null
        }
    }

    companion object {
        private const val TARGET_WIDTH = 960
        private const val TARGET_HEIGHT = 605
        private val SAFE_NAME_REGEX = Regex("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$")

        internal fun isSafeImageFileName(fileName: String): Boolean {
            val clean = fileName.trim()
            return SAFE_NAME_REGEX.matches(clean) && !clean.contains("..")
        }
        private const val USER_AGENT =
            "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36"

        internal class OversizedPayloadException(message: String) : IOException(message)

        internal data class ValidatedHttpsTarget(
            val url: URL,
            val host: String,
            val addresses: List<InetAddress>,
        )

        internal fun isBlockedNetworkAddress(addr: InetAddress): Boolean {
            if (addr.isLoopbackAddress ||
                addr.isSiteLocalAddress ||
                addr.isLinkLocalAddress ||
                addr.isAnyLocalAddress ||
                addr.isMulticastAddress
            ) {
                return true
            }
            if (addr is Inet4Address) {
                val b = addr.address
                val b0 = b[0].toInt() and 0xFF
                val b1 = b[1].toInt() and 0xFF
                val b2 = b[2].toInt() and 0xFF
                if (b0 == 0 || b0 == 10 || b0 == 127) return true
                if (b0 == 100 && b1 in 64..127) return true // CGNAT 100.64.0.0/10
                if (b0 == 169 && b1 == 254) return true // link-local 169.254.0.0/16
                if (b0 == 172 && b1 in 16..31) return true // RFC 1918
                if (b0 == 192 && b1 == 0 && (b2 == 0 || b2 == 2)) return true // IETF / TEST-NET-1
                if (b0 == 192 && b1 == 168) return true // RFC 1918
                if (b0 == 198 && (b1 in 18..19 || (b1 == 51 && b2 == 100))) return true // benchmarking / TEST-NET-2
                if (b0 == 203 && b1 == 0 && b2 == 113) return true // TEST-NET-3
                if (b0 >= 224) return true // multicast + reserved
            } else if (addr is Inet6Address) {
                val b = addr.address
                val b0 = b[0].toInt() and 0xFF
                val b1 = b[1].toInt() and 0xFF
                if ((b0 and 0xFE) == 0xFC) return true // IPv6 ULA fc00::/7
                if (b0 == 0xFE && (b1 and 0xC0) == 0x80) return true // fe80::/10
                if (b0 == 0xFF) return true // multicast ff00::/8
                // Check IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96)
                val prefixZero = (0..9).all { b[it].toInt() == 0 }
                val isV4Mapped = prefixZero && (b[10].toInt() and 0xFF) == 0xFF && (b[11].toInt() and 0xFF) == 0xFF
                val isV4Compat = prefixZero && b[10].toInt() == 0 && b[11].toInt() == 0
                if (isV4Mapped || isV4Compat) {
                    val v4 = InetAddress.getByAddress(b.copyOfRange(12, 16))
                    if (isBlockedNetworkAddress(v4)) return true
                }
                // Check 6to4 (2002::/16) embedded IPv4
                if (b0 == 0x20 && b1 == 0x02) {
                    val v4 = InetAddress.getByAddress(b.copyOfRange(2, 6))
                    if (isBlockedNetworkAddress(v4)) return true
                }
                // Block Teredo (2001:0000::/32), Documentation (2001:db8::/32), and NAT64 local-use (64:ff9b:1::/48)
                val b2 = b[2].toInt() and 0xFF
                val b3 = b[3].toInt() and 0xFF
                val b4 = b[4].toInt() and 0xFF
                val b5 = b[5].toInt() and 0xFF
                if (b0 == 0x20 && b1 == 0x01 && b2 == 0x00 && b3 == 0x00) return true
                if (b0 == 0x20 && b1 == 0x01 && b2 == 0x0D && b3 == 0xB8) return true
                if (b0 == 0x00 && b1 == 0x64 && b2 == 0xFF && b3 == 0x9B && b4 == 0x00 && b5 == 0x01) return true
                // Check IPv4-translated (::ffff:0:0:0/96)
                if ((0..7).all { b[it].toInt() == 0 } && (b[8].toInt() and 0xFF) == 0xFF &&
                    (b[9].toInt() and 0xFF) == 0xFF && b[10].toInt() == 0 && b[11].toInt() == 0
                ) {
                    val v4 = InetAddress.getByAddress(b.copyOfRange(12, 16))
                    if (isBlockedNetworkAddress(v4)) return true
                }
                // Check NAT64 (64:ff9b::/96) embedded IPv4
                if (b0 == 0x00 && b1 == 0x64 && b2 == 0xFF && b3 == 0x9B &&
                    (4..11).all { b[it].toInt() == 0 }
                ) {
                    val v4 = InetAddress.getByAddress(b.copyOfRange(12, 16))
                    if (isBlockedNetworkAddress(v4)) return true
                }
            }
            return false
        }

        internal fun resolveSafeTarget(
            rawUrl: String,
            dnsResolver: (String) -> Array<InetAddress> = InetAddress::getAllByName,
        ): ValidatedHttpsTarget? {
            val parsed = try { URL(rawUrl) } catch (_: Exception) { return null }
            if (!parsed.protocol.equals("https", ignoreCase = true)) return null
            if (!parsed.userInfo.isNullOrEmpty()) return null
            val host = parsed.host?.trim().orEmpty()
            if (host.isEmpty()) return null
            if (parsed.port != -1 && parsed.port != 443) return null
            val resolved = try { dnsResolver(host) } catch (_: Exception) { return null }
            if (resolved.isEmpty() || resolved.any { isBlockedNetworkAddress(it) }) return null
            return ValidatedHttpsTarget(parsed, host, resolved.toList())
        }

        internal fun buildPinnedUrl(original: URL, pinnedIp: InetAddress): URL {
            val rawIp = pinnedIp.hostAddress?.substringBefore('%').orEmpty()
            val literalHost = if (pinnedIp is Inet6Address) "[$rawIp]" else rawIp
            return URL(original.protocol, literalHost, original.port, original.file)
        }

        internal fun readBoundedExactly(input: InputStream, maxBytes: Int): ByteArray {
            val out = ByteArrayOutputStream()
            val buf = ByteArray(8192)
            var total = 0
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                if (n == 0) continue
                total += n
                if (total > maxBytes) {
                    throw OversizedPayloadException("封面资源体积超过大小限制")
                }
                out.write(buf, 0, n)
            }
            return out.toByteArray()
        }

        internal fun openPinnedHttpsConnection(
            target: ValidatedHttpsTarget,
            pinnedIp: InetAddress,
            baseSslSocketFactory: SSLSocketFactory = HttpsURLConnection.getDefaultSSLSocketFactory(),
            baseHostnameVerifier: HostnameVerifier = HttpsURLConnection.getDefaultHostnameVerifier(),
        ): HttpsURLConnection {
            val pinnedUrl = buildPinnedUrl(target.url, pinnedIp)
            return (pinnedUrl.openConnection() as HttpsURLConnection).apply {
                connectTimeout = 5000
                readTimeout = 5000
                instanceFollowRedirects = false
                setRequestProperty("Host", target.host)
                setRequestProperty("User-Agent", USER_AGENT)
                sslSocketFactory = PinnedHostSSLSocketFactory(baseSslSocketFactory, target.host, pinnedIp)
                hostnameVerifier = HostnameVerifier { _, session ->
                    baseHostnameVerifier.verify(target.host, session)
                }
            }
        }

        internal fun resolveOgImageUrl(pageUrl: URL, rawImgUrl: String): String? {
            val trimmed = rawImgUrl.trim()
            if (trimmed.isEmpty()) return null
            val resolved = try {
                when {
                    trimmed.startsWith("//") -> URL("https:$trimmed")
                    else -> URL(pageUrl, trimmed)
                }
            } catch (_: Exception) {
                return null
            }
            return if (resolved.protocol.equals("https", ignoreCase = true)) resolved.toString() else null
        }

        internal fun configurePinnedSslParameters(
            params: SSLParameters,
            expectedHost: String,
            sdkInt: Int = android.os.Build.VERSION.SDK_INT,
        ) {
            val asciiHost = try { IDN.toASCII(expectedHost.trim()) } catch (_: Exception) { "" }
            val isIpLiteral = asciiHost.contains(':') || asciiHost.matches(Regex("^\\d{1,3}(\\.\\d{1,3}){3}$"))
            if (asciiHost.isNotEmpty() && !isIpLiteral) {
                try {
                    params.serverNames = listOf(SNIHostName(asciiHost))
                } catch (_: IllegalArgumentException) {
                    // Skip SNI for non-RFC host literals while keeping HTTPS hostname verification intact
                }
            }
            params.endpointIdentificationAlgorithm = "HTTPS"
            if (sdkInt >= android.os.Build.VERSION_CODES.Q) {
                params.applicationProtocols = arrayOf("http/1.1")
            }
        }

        private fun applyPinnedTlsParameters(socket: SSLSocket, expectedHost: String) {
            val params = socket.sslParameters
            configurePinnedSslParameters(params, expectedHost)
            socket.sslParameters = params
        }

        private class PinnedHostSSLSocketFactory(
            private val delegate: SSLSocketFactory,
            private val expectedHost: String,
            private val pinnedIp: InetAddress,
        ) : SSLSocketFactory() {

            override fun getDefaultCipherSuites(): Array<String> = delegate.defaultCipherSuites
            override fun getSupportedCipherSuites(): Array<String> = delegate.supportedCipherSuites

            private fun verifyRemoteIp(remote: InetAddress?) {
                if (remote == null || isBlockedNetworkAddress(remote) || !remote.address.contentEquals(pinnedIp.address)) {
                    throw SecurityException("Blocked or unexpected remote IP: ${remote?.hostAddress}")
                }
            }

            private fun wrapConnected(s: Socket, port: Int, autoClose: Boolean): Socket {
                verifyRemoteIp(s.inetAddress)
                val ssl = delegate.createSocket(s, expectedHost, port, autoClose) as SSLSocket
                applyPinnedTlsParameters(ssl, expectedHost)
                return PinnedHostSSLSocket(ssl, expectedHost, pinnedIp)
            }

            override fun createSocket(): Socket {
                val raw = delegate.createSocket() as SSLSocket
                return PinnedHostSSLSocket(raw, expectedHost, pinnedIp)
            }

            override fun createSocket(s: Socket, host: String, port: Int, autoClose: Boolean): Socket {
                return try {
                    wrapConnected(s, port, autoClose)
                } catch (t: Throwable) {
                    try { s.close() } catch (_: Exception) { /* socket close cleanup */ }
                    throw t
                }
            }

            private fun connectAndWrap(port: Int, localBind: InetSocketAddress? = null): Socket {
                val raw = Socket()
                return try {
                    if (localBind != null) raw.bind(localBind)
                    raw.connect(InetSocketAddress(pinnedIp, port), 5000)
                    createSocket(raw, expectedHost, port, true)
                } catch (t: Throwable) {
                    try { raw.close() } catch (_: Exception) { /* socket close cleanup */ }
                    throw t
                }
            }

            override fun createSocket(host: String, port: Int): Socket {
                verifyRemoteIp(pinnedIp)
                return connectAndWrap(port)
            }

            override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket {
                verifyRemoteIp(pinnedIp)
                return connectAndWrap(port, InetSocketAddress(localHost, localPort))
            }

            override fun createSocket(host: InetAddress, port: Int): Socket {
                verifyRemoteIp(host)
                verifyRemoteIp(pinnedIp)
                return connectAndWrap(port)
            }

            override fun createSocket(
                address: InetAddress,
                port: Int,
                localAddress: InetAddress,
                localPort: Int,
            ): Socket {
                verifyRemoteIp(address)
                verifyRemoteIp(pinnedIp)
                return connectAndWrap(port, InetSocketAddress(localAddress, localPort))
            }
        }

        private class PinnedHostSSLSocket(
            private val base: SSLSocket,
            private val expectedHost: String,
            private val pinnedIp: InetAddress,
        ) : SSLSocket() {

            override fun connect(endpoint: SocketAddress) = connect(endpoint, 0)

            override fun connect(endpoint: SocketAddress, timeout: Int) {
                if (isBlockedNetworkAddress(pinnedIp)) {
                    throw SecurityException("Blocked pinned target IP: ${pinnedIp.hostAddress}")
                }
                val isa = endpoint as? InetSocketAddress
                val addr = isa?.address
                if (addr != null && (isBlockedNetworkAddress(addr) || !addr.address.contentEquals(pinnedIp.address))) {
                    throw SecurityException("Blocked or unexpected target IP: ${addr.hostAddress}")
                }
                val port = isa?.port ?: 443
                base.connect(InetSocketAddress(pinnedIp, port), timeout)
                verifyConnectedAddress()
                applyPinnedTlsParameters(base, expectedHost)
            }

            private fun verifyConnectedAddress() {
                val remote = base.inetAddress
                if (remote == null || isBlockedNetworkAddress(remote) || !remote.address.contentEquals(pinnedIp.address)) {
                    try { base.close() } catch (_: Exception) { /* socket close cleanup */ }
                    throw SecurityException("Connected remote IP mismatch: ${remote?.hostAddress}")
                }
            }

            override fun bind(bindpoint: SocketAddress?) = base.bind(bindpoint)
            override fun getInetAddress(): InetAddress? = base.inetAddress
            override fun getLocalAddress(): InetAddress = base.localAddress
            override fun getPort(): Int = base.port
            override fun getLocalPort(): Int = base.localPort
            override fun getRemoteSocketAddress(): SocketAddress? = base.remoteSocketAddress
            override fun getLocalSocketAddress(): SocketAddress? = base.localSocketAddress
            override fun getChannel() = base.channel
            override fun getInputStream() = base.inputStream
            override fun getOutputStream() = base.outputStream
            override fun setTcpNoDelay(on: Boolean) { base.tcpNoDelay = on }
            override fun getTcpNoDelay(): Boolean = base.tcpNoDelay
            override fun setSoLinger(on: Boolean, linger: Int) = base.setSoLinger(on, linger)
            override fun getSoLinger(): Int = base.soLinger
            override fun sendUrgentData(data: Int) = base.sendUrgentData(data)
            override fun setOOBInline(on: Boolean) { base.oobInline = on }
            override fun getOOBInline(): Boolean = base.oobInline
            override fun setSoTimeout(timeout: Int) { base.soTimeout = timeout }
            override fun getSoTimeout(): Int = base.soTimeout
            override fun setSendBufferSize(size: Int) { base.sendBufferSize = size }
            override fun getSendBufferSize(): Int = base.sendBufferSize
            override fun setReceiveBufferSize(size: Int) { base.receiveBufferSize = size }
            override fun getReceiveBufferSize(): Int = base.receiveBufferSize
            override fun setKeepAlive(on: Boolean) { base.keepAlive = on }
            override fun getKeepAlive(): Boolean = base.keepAlive
            override fun setTrafficClass(tc: Int) { base.trafficClass = tc }
            override fun getTrafficClass(): Int = base.trafficClass
            override fun setReuseAddress(on: Boolean) { base.reuseAddress = on }
            override fun getReuseAddress(): Boolean = base.reuseAddress
            override fun close() = base.close()
            override fun shutdownInput() = base.shutdownInput()
            override fun shutdownOutput() = base.shutdownOutput()
            override fun toString(): String = base.toString()
            override fun isConnected(): Boolean = base.isConnected
            override fun isBound(): Boolean = base.isBound
            override fun isClosed(): Boolean = base.isClosed
            override fun isInputShutdown(): Boolean = base.isInputShutdown
            override fun isOutputShutdown(): Boolean = base.isOutputShutdown
            override fun setPerformancePreferences(connectionTime: Int, latency: Int, bandwidth: Int) =
                base.setPerformancePreferences(connectionTime, latency, bandwidth)

            override fun <T : Any?> setOption(name: SocketOption<T>?, value: T): Socket {
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.TIRAMISU) {
                    base.setOption(name, value)
                }
                return this
            }

            override fun <T : Any?> getOption(name: SocketOption<T>?): T {
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.TIRAMISU) {
                    return base.getOption(name)
                }
                throw UnsupportedOperationException("Socket.getOption requires API 33+")
            }

            override fun supportedOptions(): MutableSet<SocketOption<*>> {
                return if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.TIRAMISU) {
                    base.supportedOptions()
                } else {
                    mutableSetOf()
                }
            }

            override fun getSupportedCipherSuites(): Array<String> = base.supportedCipherSuites
            override fun getEnabledCipherSuites(): Array<String> = base.enabledCipherSuites
            override fun setEnabledCipherSuites(suites: Array<out String>?) { base.enabledCipherSuites = suites }
            override fun getSupportedProtocols(): Array<String> = base.supportedProtocols
            override fun getEnabledProtocols(): Array<String> = base.enabledProtocols
            override fun setEnabledProtocols(protocols: Array<out String>?) { base.enabledProtocols = protocols }
            override fun getSession(): SSLSession = base.session
            override fun getHandshakeSession(): SSLSession? = base.handshakeSession
            override fun addHandshakeCompletedListener(listener: HandshakeCompletedListener?) =
                base.addHandshakeCompletedListener(listener)
            override fun removeHandshakeCompletedListener(listener: HandshakeCompletedListener?) =
                base.removeHandshakeCompletedListener(listener)
            override fun startHandshake() {
                verifyConnectedAddress()
                applyPinnedTlsParameters(base, expectedHost)
                base.startHandshake()
            }
            override fun setUseClientMode(mode: Boolean) { base.useClientMode = mode }
            override fun getUseClientMode(): Boolean = base.useClientMode
            override fun setNeedClientAuth(need: Boolean) { base.needClientAuth = need }
            override fun getNeedClientAuth(): Boolean = base.needClientAuth
            override fun setWantClientAuth(want: Boolean) { base.wantClientAuth = want }
            override fun getWantClientAuth(): Boolean = base.wantClientAuth
            override fun setEnableSessionCreation(flag: Boolean) { base.enableSessionCreation = flag }
            override fun getEnableSessionCreation(): Boolean = base.enableSessionCreation
            override fun getSSLParameters(): SSLParameters = base.sslParameters
            override fun setSSLParameters(params: SSLParameters) {
                configurePinnedSslParameters(params, expectedHost)
                base.sslParameters = params
            }
            override fun getApplicationProtocol(): String? =
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) base.applicationProtocol else null

            override fun getHandshakeApplicationProtocol(): String? =
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) base.handshakeApplicationProtocol else null

            override fun setHandshakeApplicationProtocolSelector(
                selector: BiFunction<SSLSocket, MutableList<String>, String>?
            ) {
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
                    base.handshakeApplicationProtocolSelector = selector
                }
            }

            override fun getHandshakeApplicationProtocolSelector(): BiFunction<SSLSocket, MutableList<String>, String>? =
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
                    base.handshakeApplicationProtocolSelector
                } else {
                    null
                }
        }
    }
}
