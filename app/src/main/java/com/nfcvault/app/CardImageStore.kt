package com.nfcvault.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import java.io.File
import java.io.ByteArrayOutputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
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
        if (!SAFE_NAME_REGEX.matches(clean)) return null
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

        // 3. Apply EXIF rotation
        if (rotationDeg != 0f) {
            val matrix = Matrix().apply { postRotate(rotationDeg) }
            val rotated = Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, matrix, true)
            if (rotated !== decoded) {
                decoded.recycle()
                decoded = rotated
            }
        }

        // 4. Center-crop to standard card aspect ratio (1.586:1)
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

        val cropped = Bitmap.createBitmap(decoded, cropX, cropY, max(1, cropW), max(1, cropH))
        if (cropped !== decoded) {
            decoded.recycle()
        }

        // 5. Scale down cleanly to 960x605 if larger
        val finalBmp = if (cropped.width > TARGET_WIDTH || cropped.height > TARGET_HEIGHT) {
            val scaled = Bitmap.createScaledBitmap(cropped, TARGET_WIDTH, TARGET_HEIGHT, true)
            if (scaled !== cropped) cropped.recycle()
            scaled
        } else {
            cropped
        }

        // 6. Persist compact JPEG
        val fileName = "bg_${System.currentTimeMillis()}_${(1000..9999).random()}.jpg"
        val outFile = File(bgDir, fileName)
        return try {
            FileOutputStream(outFile).use { fos ->
                finalBmp.compress(Bitmap.CompressFormat.JPEG, 86, fos)
                fos.flush()
            }
            fileName
        } catch (_: Exception) {
            outFile.delete()
            null
        } finally {
            finalBmp.recycle()
        }
    }

    fun fetchCoverFromUrl(rawUrl: String): Pair<String?, String> {
        val trimmed = rawUrl.trim()
        if (!trimmed.startsWith("https://", ignoreCase = true) && !trimmed.startsWith("http://", ignoreCase = true)) {
            return null to "需要有效网址才能抓取封面"
        }
        return try {
            val (htmlBytes, contentType) = downloadBounded(trimmed, maxBytes = 256 * 1024)
                ?: return null to "无法连接音乐平台页面"
            if (contentType.startsWith("image/", ignoreCase = true)) {
                val saved = importFromBytes(htmlBytes)
                return if (saved != null) saved to "" else null to "封面图片解码失败"
            }
            val html = String(htmlBytes, Charsets.UTF_8)
            val imgUrl = extractOgImageUrl(html) ?: return null to "页面未提供可公开读取的封面图"
            val resolvedUrl = when {
                imgUrl.startsWith("//") -> "https:$imgUrl"
                imgUrl.startsWith("http://") -> "https://${imgUrl.removePrefix("http://")}"
                else -> imgUrl
            }
            val (imgBytes, _) = downloadBounded(resolvedUrl, maxBytes = 4 * 1024 * 1024)
                ?: return null to "封面图下载超时"
            val saved = importFromBytes(imgBytes)
            if (saved != null) saved to "" else null to "封面图格式不支持"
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

    private fun downloadBounded(urlStr: String, maxBytes: Int): Pair<ByteArray, String>? {
        var current = urlStr
        for (hop in 0 until 4) {
            val conn = (URL(current).openConnection() as HttpURLConnection).apply {
                connectTimeout = 5000
                readTimeout = 5000
                instanceFollowRedirects = false
                setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36")
            }
            try {
                val code = conn.responseCode
                if (code in 301..308) {
                    val loc = conn.getHeaderField("Location")?.trim() ?: return null
                    current = URL(URL(current), loc).toString()
                    continue
                }
                if (code !in 200..299) return null
                val ctype = conn.contentType ?: ""
                val out = ByteArrayOutputStream()
                conn.inputStream.use { input ->
                    val buf = ByteArray(8192)
                    var total = 0
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        total += n
                        if (total > maxBytes) break
                        out.write(buf, 0, n)
                    }
                }
                return out.toByteArray() to ctype
            } finally {
                conn.disconnect()
            }
        }
        return null
    }

    private fun importFromBytes(bytes: ByteArray): String? {
        if (bytes.isEmpty()) return null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

        var sample = 1
        val maxOrig = max(bounds.outWidth, bounds.outHeight)
        while (maxOrig / (sample * 2) >= 1400) sample *= 2

        val decoded = BitmapFactory.decodeByteArray(
            bytes,
            0,
            bytes.size,
            BitmapFactory.Options().apply {
                inSampleSize = sample
                inPreferredConfig = Bitmap.Config.ARGB_8888
            }
        ) ?: return null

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
        val cropped = Bitmap.createBitmap(decoded, cropX, cropY, max(1, cropW), max(1, cropH))
        if (cropped !== decoded) decoded.recycle()

        val finalBmp = if (cropped.width > TARGET_WIDTH || cropped.height > TARGET_HEIGHT) {
            val scaled = Bitmap.createScaledBitmap(cropped, TARGET_WIDTH, TARGET_HEIGHT, true)
            if (scaled !== cropped) cropped.recycle()
            scaled
        } else {
            cropped
        }
        val fileName = "bg_${System.currentTimeMillis()}_${(1000..9999).random()}.jpg"
        val outFile = File(bgDir, fileName)
        return try {
            FileOutputStream(outFile).use { fos ->
                finalBmp.compress(Bitmap.CompressFormat.JPEG, 86, fos)
                fos.flush()
            }
            fileName
        } catch (_: Exception) {
            outFile.delete()
            null
        } finally {
            finalBmp.recycle()
        }
    }

    companion object {
        private const val TARGET_WIDTH = 960
        private const val TARGET_HEIGHT = 605
        private val SAFE_NAME_REGEX = Regex("^[a-zA-Z0-9._-]+$")
    }
}
