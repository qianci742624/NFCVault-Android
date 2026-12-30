package com.nfcvault.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Imports user-selected gallery photos, respects EXIF orientation, center-crops to
 * standard credit-card aspect ratio (1.586:1, 960x606), and persists as compact JPEGs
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

    private fun readExifRotation(openStream: () -> java.io.InputStream?): Float = try {
        openStream()?.use { stream ->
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

    private fun computeSampleSize(width: Int, height: Int): Int {
        var sample = 1
        val maxOrig = max(width, height)
        while (maxOrig / (sample * 2) >= 1400) sample *= 2
        return sample
    }

    private fun rotateCropAndSave(decodedInput: Bitmap, rotationDeg: Float): String? {
        var decoded = decodedInput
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

    fun importFromUri(uri: Uri): String? {
        val resolver = context.contentResolver
        val rotationDeg = readExifRotation { resolver.openInputStream(uri) }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        resolver.openInputStream(uri)?.use { stream -> BitmapFactory.decodeStream(stream, null, bounds) }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

        val decodeOpts = BitmapFactory.Options().apply {
            inSampleSize = computeSampleSize(bounds.outWidth, bounds.outHeight)
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        val decoded = resolver.openInputStream(uri)?.use { stream ->
            BitmapFactory.decodeStream(stream, null, decodeOpts)
        } ?: return null
        return rotateCropAndSave(decoded, rotationDeg)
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
                val ok = finalBmp.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, fos)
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

    internal fun fetchMediaMetadataFromUrl(rawUrl: String): MediaLinkResolver.MediaFetchResult =
        MediaLinkResolver.fetchMediaMetadataFromUrl(rawUrl, ::importFromBytes)

    private fun importFromBytes(bytes: ByteArray): String? {
        if (bytes.isEmpty()) return null
        val rotationDeg = readExifRotation { ByteArrayInputStream(bytes) }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

        val decoded = BitmapFactory.decodeByteArray(
            bytes,
            0,
            bytes.size,
            BitmapFactory.Options().apply {
                inSampleSize = computeSampleSize(bounds.outWidth, bounds.outHeight)
                inPreferredConfig = Bitmap.Config.ARGB_8888
            }
        ) ?: return null
        return rotateCropAndSave(decoded, rotationDeg)
    }

    companion object {
        private const val TARGET_WIDTH = 960
        private const val TARGET_HEIGHT = 606
        private const val JPEG_QUALITY = 86
        private val SAFE_FILENAME_REGEX = Regex("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$")

        internal fun isSafeImageFileName(fileName: String): Boolean {
            if (fileName.isEmpty() || fileName.contains("..")) return false
            return SAFE_FILENAME_REGEX.matches(fileName)
        }
    }
}
