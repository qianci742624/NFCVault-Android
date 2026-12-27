package com.nfcvault.app

import android.content.ContentResolver
import android.graphics.BitmapFactory
import android.net.Uri
import com.google.zxing.*
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader

internal object QrReader {
    fun read(resolver: ContentResolver, uri: Uri): String {
        require(uri.scheme == "content")
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it,null,options) }
        val side = maxOf(options.outWidth,options.outHeight)
        require(side in 1..32768)
        options.inJustDecodeBounds = false
        while (side / options.inSampleSize.coerceAtLeast(1) > 1800)
            options.inSampleSize = options.inSampleSize.coerceAtLeast(1) * 2
        val bmp = requireNotNull(resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it,null,options) })
        val w = bmp.width
        val h = bmp.height
        val pixels = IntArray(w*h)
        try { bmp.getPixels(pixels,0,w,0,0,w,h) } finally { bmp.recycle() }
        val image = BinaryBitmap(HybridBinarizer(RGBLuminanceSource(w,h,pixels)))
        val text = QRCodeReader().decode(image,mapOf(DecodeHintType.TRY_HARDER to true)).text
        require(text.startsWith("nfcvault://"))
        return text
    }
}
