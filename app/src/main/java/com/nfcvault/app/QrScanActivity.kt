package com.nfcvault.app

import android.graphics.Matrix
import android.util.Log
import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ImageFormat
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.SurfaceTexture
import android.graphics.drawable.GradientDrawable
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.ImageReader
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Size
import android.util.TypedValue
import android.view.Gravity
import android.view.Surface
import android.view.TextureView
import android.view.View
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import java.util.concurrent.atomic.AtomicBoolean

class QrScanActivity : AppCompatActivity() {

    private lateinit var textureView: TextureView
    private lateinit var hintText: TextView
    private lateinit var torchBtn: Button

    @Volatile private var cameraDevice: CameraDevice? = null
    @Volatile private var captureSession: CameraCaptureSession? = null
    @Volatile private var previewSurface: Surface? = null
    @Volatile private var previewRequestBuilder: CaptureRequest.Builder? = null
    @Volatile private var imageReader: ImageReader? = null
    private var bgThread: HandlerThread? = null
    private var bgHandler: Handler? = null
    private val mainHandler = Handler(Looper.getMainLooper())

    @Volatile private var isPaused = false
    @Volatile private var hasFlash = false
    @Volatile private var torchOn = false
    @Volatile private var lastPreviewWidth = 0
    @Volatile private var lastPreviewHeight = 0
    @Volatile private var sensorOrientationDeg = 90
    private var lastDecodeMs = 0L
    private val handledResult = AtomicBoolean(false)
    private val qrReader = QRCodeReader()
    private val decodeHints = mapOf(DecodeHintType.TRY_HARDER to true)

    private val surfaceListener = object : TextureView.SurfaceTextureListener {
        override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) {
            openCameraIfReady()
        }

        override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {
            if (lastPreviewWidth > 0 && lastPreviewHeight > 0) {
                applyPreviewAspectTransform(lastPreviewWidth, lastPreviewHeight)
            }
        }
        override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean = true
        override fun onSurfaceTextureUpdated(surface: SurfaceTexture) = Unit
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            setResult(RESULT_CANCELED)
            finish()
            return
        }

        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
        }

        textureView = TextureView(this)
        root.addView(
            textureView,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        )

        val overlay = ScanOverlayView(this)
        root.addView(
            overlay,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        )

        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), dp(14), dp(16), dp(12))
        }

        val closeBtn = makePillButton("关闭") {
            setResult(RESULT_CANCELED)
            finish()
        }
        val titleTv = TextView(this).apply {
            text = "扫描分享二维码"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        torchBtn = makePillButton("手电筒") {
            toggleTorch()
        }.apply {
            visibility = View.INVISIBLE
        }
        topBar.addView(closeBtn)
        topBar.addView(titleTv)
        topBar.addView(torchBtn)
        root.addView(
            topBar,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.TOP
            )
        )

        val bottomBar = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(20), dp(12), dp(20), dp(26))
        }
        hintText = TextView(this).apply {
            text = "将 NFCVault 卡片分享二维码放入框内自动识别"
            setTextColor(Color.parseColor("#E6FFFFFF"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
            gravity = Gravity.CENTER
            setPadding(dp(14), dp(8), dp(14), dp(8))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#88000000"))
                cornerRadius = dp(999).toFloat()
            }
        }
        val galleryBtn = makePillButton("从相册选择二维码").apply {
            val lp = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(14) }
            layoutParams = lp
            setOnClickListener {
                setResult(RESULT_PICK_GALLERY)
                finish()
            }
        }
        bottomBar.addView(hintText)
        bottomBar.addView(galleryBtn)
        root.addView(
            bottomBar,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM
            )
        )

        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val sys = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            topBar.setPadding(dp(16), sys.top + dp(12), dp(16), dp(10))
            bottomBar.setPadding(dp(20), dp(12), dp(20), sys.bottom + dp(24))
            insets
        }

        setContentView(root)
    }

    override fun onResume() {
        super.onResume()
        isPaused = false
        startBackgroundThread()
        if (textureView.isAvailable) {
            openCameraIfReady()
        } else {
            textureView.surfaceTextureListener = surfaceListener
        }
    }

    override fun onPause() {
        isPaused = true
        closeCamera()
        stopBackgroundThread()
        super.onPause()
    }

    private fun startBackgroundThread() {
        if (bgThread != null) return
        bgThread = HandlerThread("QrScanCamera").also {
            it.start()
            bgHandler = Handler(it.looper)
        }
    }

    private fun stopBackgroundThread() {
        bgThread?.quitSafely()
        try {
            bgThread?.join(500)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        bgThread = null
        bgHandler = null
    }

    @SuppressLint("MissingPermission")
    private fun openCameraIfReady() {
        if (cameraDevice != null || handledResult.get()) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            return
        }
        try {
            val manager = getSystemService(Context.CAMERA_SERVICE) as CameraManager
            val cameraId = manager.cameraIdList.firstOrNull { id ->
                manager.getCameraCharacteristics(id)
                    .get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK
            } ?: manager.cameraIdList.firstOrNull() ?: run {
                showHint("未检测到可用摄像头，可改用相册选图")
                return
            }

            val chars = manager.getCameraCharacteristics(cameraId)
            hasFlash = chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
            sensorOrientationDeg = chars.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 90
            mainHandler.post {
                torchBtn.visibility = if (hasFlash) View.VISIBLE else View.INVISIBLE
            }

            val map = chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
            val previewSize = chooseOptimalSize(
                map?.getOutputSizes(SurfaceTexture::class.java) ?: emptyArray(),
                1280
            )
            val yuvSize = chooseOptimalSize(
                map?.getOutputSizes(ImageFormat.YUV_420_888) ?: emptyArray(),
                960
            )

            lastPreviewWidth = previewSize.width
            lastPreviewHeight = previewSize.height
            textureView.surfaceTexture?.setDefaultBufferSize(previewSize.width, previewSize.height)
            mainHandler.post { applyPreviewAspectTransform(previewSize.width, previewSize.height) }
            imageReader?.close()
            imageReader = ImageReader.newInstance(yuvSize.width, yuvSize.height, ImageFormat.YUV_420_888, 2).apply {
                setOnImageAvailableListener({ reader ->
                    val image = reader.acquireLatestImage() ?: return@setOnImageAvailableListener
                    try {
                        processImage(image)
                    } finally {
                        image.close()
                    }
                }, bgHandler)
            }

            manager.openCamera(cameraId, object : CameraDevice.StateCallback() {
                override fun onOpened(camera: CameraDevice) {
                    if (isPaused || isFinishing || isDestroyed) {
                        try { camera.close() } catch (_: Exception) { /* closed on pause race */ }
                        return
                    }
                    cameraDevice = camera
                    startPreviewSession(camera)
                }

                override fun onDisconnected(camera: CameraDevice) {
                    camera.close()
                    if (cameraDevice === camera) cameraDevice = null
                }

                override fun onError(camera: CameraDevice, error: Int) {
                    camera.close()
                    if (cameraDevice === camera) cameraDevice = null
                    showHint("摄像头启动异常，请返回重试或改用相册选图")
                }
            }, bgHandler)
        } catch (_: Exception) {
            showHint("无法打开摄像头，请检查权限或改用相册选图")
        }
    }

    private fun startPreviewSession(camera: CameraDevice) {
        val st = textureView.surfaceTexture ?: return
        val reader = imageReader ?: return
        try { previewSurface?.release() } catch (_: Exception) { /* prior surface cleanup */ }
        val surface = Surface(st)
        previewSurface = surface
        val analysisSurface = reader.surface

        try {
            val builder = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                addTarget(surface)
                addTarget(analysisSurface)
                set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
                set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
                if (torchOn && hasFlash) {
                    set(CaptureRequest.FLASH_MODE, CaptureRequest.FLASH_MODE_TORCH)
                }
            }
            previewRequestBuilder = builder

            @Suppress("DEPRECATION")
            camera.createCaptureSession(
                listOf(surface, analysisSurface),
                object : CameraCaptureSession.StateCallback() {
                    override fun onConfigured(session: CameraCaptureSession) {
                        if (isPaused || isFinishing || isDestroyed || cameraDevice == null) {
                            try { session.close() } catch (_: Exception) { /* closed on pause race */ }
                            return
                        }
                        captureSession = session
                        try {
                            session.setRepeatingRequest(builder.build(), null, bgHandler)
                        } catch (e: Exception) {
                            Log.w(TAG, "Camera setRepeatingRequest failed", e)
                        }
                    }

                    override fun onConfigureFailed(session: CameraCaptureSession) {
                        showHint("相机预览初始化失败，请改用相册选图")
                    }
                },
                bgHandler
            )
        } catch (_: Exception) {
            showHint("相机预览创建失败，请改用相册选图")
        }
    }

    private fun toggleTorch() {
        if (!hasFlash) return
        val session = captureSession ?: return
        val builder = previewRequestBuilder ?: return
        torchOn = !torchOn
        try {
            builder.set(
                CaptureRequest.FLASH_MODE,
                if (torchOn) CaptureRequest.FLASH_MODE_TORCH else CaptureRequest.FLASH_MODE_OFF
            )
            session.setRepeatingRequest(builder.build(), null, bgHandler)
            torchBtn.text = if (torchOn) "关灯" else "手电筒"
        } catch (_: Exception) {
            torchOn = false
            torchBtn.text = "手电筒"
        }
    }

    private fun processImage(image: android.media.Image) {
        if (handledResult.get()) return
        val now = SystemClock.elapsedRealtime()
        if (now - lastDecodeMs < 140L) return
        lastDecodeMs = now

        val yPlane = image.planes.firstOrNull() ?: return
        val w = image.width
        val h = image.height
        val rowStride = yPlane.rowStride
        val buf = yPlane.buffer
        val data = ByteArray(w * h)
        if (rowStride == w) {
            buf.get(data, 0, w * h)
        } else {
            val row = ByteArray(rowStride)
            for (y in 0 until h) {
                val remaining = buf.remaining()
                val toRead = minOf(rowStride, remaining)
                if (toRead < w) break
                buf.get(row, 0, toRead)
                System.arraycopy(row, 0, data, y * w, w)
            }
        }

        val decoded = decodeYuv(data, w, h) ?: decodeYuv(rotate90Cw(data, w, h), h, w) ?: return
        if (decoded.startsWith("nfcvault://")) {
            if (handledResult.compareAndSet(false, true)) {
                vibrateSuccess()
                mainHandler.post {
                    setResult(RESULT_OK, Intent().putExtra(EXTRA_QR_CODE, decoded))
                    finish()
                }
            }
        } else {
            showHint("非 NFCVault 分享二维码，请对准卡包分享码")
        }
    }

    private fun decodeYuv(yData: ByteArray, width: Int, height: Int): String? {
        return try {
            val source = PlanarYUVLuminanceSource(yData, width, height, 0, 0, width, height, false)
            val bitmap = BinaryBitmap(HybridBinarizer(source))
            qrReader.decode(bitmap, decodeHints).text
        } catch (_: Exception) {
            null
        } finally {
            qrReader.reset()
        }
    }

    private fun rotate90Cw(src: ByteArray, width: Int, height: Int): ByteArray {
        val dst = ByteArray(width * height)
        for (y in 0 until height) {
            val rowOffset = y * width
            val dstCol = height - 1 - y
            for (x in 0 until width) {
                dst[x * height + dstCol] = src[rowOffset + x]
            }
        }
        return dst
    }

    private fun closeCamera() {
        try { captureSession?.close() } catch (_: Exception) { /* close() cleanup: ignore camera teardown error */ }
        captureSession = null
        try { cameraDevice?.close() } catch (_: Exception) { /* close() cleanup: ignore camera teardown error */ }
        cameraDevice = null
        try { imageReader?.close() } catch (_: Exception) { /* close() cleanup: ignore camera teardown error */ }
        imageReader = null
        try { previewSurface?.release() } catch (_: Exception) { /* surface cleanup */ }
        previewSurface = null
        previewRequestBuilder = null
        torchOn = false
    }

    private fun showHint(msg: String) {
        mainHandler.post {
            if (!isFinishing) hintText.text = msg
        }
    }

    private fun vibrateSuccess() {
        try {
            val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                (getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
            } else {
                @Suppress("DEPRECATION")
                getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vibrator?.vibrate(VibrationEffect.createOneShot(40L, VibrationEffect.DEFAULT_AMPLITUDE))
            }
        } catch (e: Exception) {
            Log.w(TAG, "QR scan haptic feedback failed", e)
        }
    }

    private fun applyPreviewAspectTransform(bufW: Int, bufH: Int) {
        val viewW = textureView.width.toFloat()
        val viewH = textureView.height.toFloat()
        if (viewW <= 0f || viewH <= 0f || bufW <= 0 || bufH <= 0) return
        val swapAxes = (sensorOrientationDeg % 180) != 0
        val previewW = (if (swapAxes) minOf(bufW, bufH) else maxOf(bufW, bufH)).toFloat()
        val previewH = (if (swapAxes) maxOf(bufW, bufH) else minOf(bufW, bufH)).toFloat()
        val scale = maxOf(viewW / previewW, viewH / previewH)
        val sx = (previewW * scale) / viewW
        val sy = (previewH * scale) / viewH
        val matrix = Matrix().apply { setScale(sx, sy, viewW / 2f, viewH / 2f) }
        textureView.setTransform(matrix)
    }

    private fun chooseOptimalSize(sizes: Array<Size>, maxEdge: Int): Size {
        if (sizes.isEmpty()) return Size(640, 480)
        val filtered = sizes.filter { maxOf(it.width, it.height) <= maxEdge && minOf(it.width, it.height) >= 480 }
        return (if (filtered.isNotEmpty()) filtered else sizes.toList())
            .maxByOrNull { it.width * it.height } ?: sizes[0]
    }

    private fun makePillButton(label: String, onClick: (() -> Unit)? = null): Button {
        return Button(this).apply {
            text = label
            isAllCaps = false
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            setPadding(dp(16), dp(8), dp(16), dp(8))
            minHeight = dp(38)
            minimumHeight = dp(38)
            minWidth = 0
            minimumWidth = 0
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#99181A1F"))
                setStroke(dp(1), Color.parseColor("#33FFFFFF"))
                cornerRadius = dp(999).toFloat()
            }
            if (onClick != null) setOnClickListener { onClick() }
        }
    }

    private fun dp(v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private class ScanOverlayView(context: Context) : View(context) {
        private val scrimPaint = Paint().apply {
            color = Color.parseColor("#88000000")
            style = Paint.Style.FILL
        }
        private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#E6FFFFFF")
            style = Paint.Style.STROKE
            strokeWidth = 6f
        }
        private val boxRect = RectF()

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val side = minOf(width, height) * 0.68f
            val left = (width - side) / 2f
            val top = (height - side) / 2f - side * 0.08f
            boxRect.set(left, top, left + side, top + side)

            canvas.drawRect(0f, 0f, width.toFloat(), top, scrimPaint)
            canvas.drawRect(0f, boxRect.bottom, width.toFloat(), height.toFloat(), scrimPaint)
            canvas.drawRect(0f, top, left, boxRect.bottom, scrimPaint)
            canvas.drawRect(boxRect.right, top, width.toFloat(), boxRect.bottom, scrimPaint)

            val corner = side * 0.09f
            canvas.drawRoundRect(boxRect, corner, corner, borderPaint)
        }
    }

    companion object {
        private const val TAG = "QrScanActivity"
        const val EXTRA_QR_CODE = "extra_qr_code"
        const val RESULT_PICK_GALLERY = RESULT_FIRST_USER + 1
    }
}
