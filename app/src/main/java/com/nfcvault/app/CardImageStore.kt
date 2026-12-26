package com.nfcvault.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import java.io.File
import java.io.FileOutputStream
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

    companion object {
        private const val TARGET_WIDTH = 960
        private const val TARGET_HEIGHT = 605
        private val SAFE_NAME_REGEX = Regex("^[a-zA-Z0-9._-]+$")
    }
}
