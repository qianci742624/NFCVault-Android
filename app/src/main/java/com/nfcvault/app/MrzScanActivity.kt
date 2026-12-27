package com.nfcvault.app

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
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Lightweight pure-offline Camera2 + bundled ML Kit Latin MRZ scanner for passports / travel permits.
 */
class MrzScanActivity : AppCompatActivity() {

    private lateinit var textureView: TextureView
    private lateinit var hintText: TextView
    private lateinit var torchBtn: Button

    private var cameraDevice: CameraDevice? = null
    private var captureSession: CameraCaptureSession? = null
    private var previewRequestBuilder: CaptureRequest.Builder? = null
    private var imageReader: ImageReader? = null
    private var bgThread: HandlerThread? = null
    private var bgHandler: Handler? = null
    private val mainHandler = Handler(Looper.getMainLooper())

    private var hasFlash = false
    private var torchOn = false
    private var sensorOrientation = 90
    private var lastOcrMs = 0L
    private val ocrBusy = AtomicBoolean(false)
    private val handledResult = AtomicBoolean(false)
    private val recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)

    private val surfaceListener = object : TextureView.SurfaceTextureListener {
        override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) {
            openCameraIfReady()
        }

        override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) = Unit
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

        textureView = TextureView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        }
        root.addView(textureView)

        val overlay = MrzOverlayView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        }
        root.addView(overlay)

        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), dp(14), dp(16), dp(12))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.TOP
            )
        }

        val closeBtn = makePillButton("返回") {
            setResult(RESULT_CANCELED)
            finish()
        }
        val titleView = TextView(this).apply {
            text = "扫描证件机读码 (MRZ)"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        torchBtn = makePillButton("手电筒") { toggleTorch() }
        topBar.addView(closeBtn)
        topBar.addView(titleView)
        topBar.addView(torchBtn)
        root.addView(topBar)

        val bottomBox = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(24), dp(12), dp(24), dp(26))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM
            )
        }
        hintText = TextView(this).apply {
            text = "将护照底部或通行证背面带 <<< 的机读码放入横框内"
            setTextColor(Color.parseColor("#E6FFFFFF"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
            gravity = Gravity.CENTER
        }
        bottomBox.addView(hintText)
        root.addView(bottomBox)

        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            topBar.setPadding(dp(16), bars.top + dp(12), dp(16), dp(12))
            bottomBox.setPadding(dp(24), dp(12), dp(24), bars.bottom + dp(24))
            insets
        }

        setContentView(root)
    }

    override fun onResume() {
        super.onResume()
        startBgThread()
        if (textureView.isAvailable) {
            openCameraIfReady()
        } else {
            textureView.surfaceTextureListener = surfaceListener
        }
    }

    override fun onPause() {
        closeCamera()
        stopBgThread()
        super.onPause()
    }

    override fun onDestroy() {
        try { recognizer.close() } catch (_: Exception) {}
        super.onDestroy()
    }

    private fun startBgThread() {
        if (bgThread != null) return
        bgThread = HandlerThread("mrz-scan-cam").apply { start() }
        bgHandler = Handler(bgThread!!.looper)
    }

    private fun stopBgThread() {
        bgThread?.quitSafely()
        try { bgThread?.join(300) } catch (_: Exception) {}
        bgThread = null
        bgHandler = null
    }

    @SuppressLint("MissingPermission")
    private fun openCameraIfReady() {
        if (cameraDevice != null || !textureView.isAvailable) return
        try {
            val manager = getSystemService(Context.CAMERA_SERVICE) as CameraManager
            var cameraId: String? = null
            for (id in manager.cameraIdList) {
                val chars = manager.getCameraCharacteristics(id)
                if (chars.get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK) {
                    cameraId = id
                    hasFlash = chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
                    sensorOrientation = chars.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 90
                    break
                }
            }
            if (cameraId == null && manager.cameraIdList.isNotEmpty()) {
                cameraId = manager.cameraIdList.first()
            }
            if (cameraId == null) {
                showHint("未检测到可用摄像头")
                return
            }
            mainHandler.post { torchBtn.visibility = if (hasFlash) View.VISIBLE else View.INVISIBLE }

            val chars = manager.getCameraCharacteristics(cameraId)
            val map = chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
            val yuvSizes = map?.getOutputSizes(ImageFormat.YUV_420_888)?.toList().orEmpty()
            val yuvSize = pickBestSize(yuvSizes, 1280, 720)

            imageReader = ImageReader.newInstance(yuvSize.width, yuvSize.height, ImageFormat.YUV_420_888, 2).apply {
                setOnImageAvailableListener({ reader ->
                    val image = reader.acquireLatestImage() ?: return@setOnImageAvailableListener
                    val now = SystemClock.elapsedRealtime()
                    if (handledResult.get() || now - lastOcrMs < 320L || !ocrBusy.compareAndSet(false, true)) {
                        image.close()
                        return@setOnImageAvailableListener
                    }
                    lastOcrMs = now
                    try {
                        val inputImage = InputImage.fromMediaImage(image, sensorOrientation)
                        recognizer.process(inputImage)
                            .addOnSuccessListener { visionText ->
                                val parsed = IdentityCardReader.parseMrzFromOcrText(visionText.text)
                                if (parsed != null && handledResult.compareAndSet(false, true)) {
                                    vibrateSuccess()
                                    mainHandler.post {
                                        val out = Intent().apply {
                                            putExtra(EXTRA_DOC_NO, parsed.docNumber)
                                            putExtra(EXTRA_BIRTH_DATE, parsed.birthDate)
                                            putExtra(EXTRA_EXPIRY_DATE, parsed.expiryDate)
                                            putExtra(EXTRA_MRZ_FORMAT, parsed.format)
                                        }
                                        setResult(RESULT_OK, out)
                                        finish()
                                    }
                                }
                            }
                            .addOnCompleteListener {
                                try { image.close() } catch (_: Exception) {}
                                ocrBusy.set(false)
                            }
                    } catch (_: Exception) {
                        try { image.close() } catch (_: Exception) {}
                        ocrBusy.set(false)
                    }
                }, bgHandler)
            }

            manager.openCamera(cameraId, object : CameraDevice.StateCallback() {
                override fun onOpened(camera: CameraDevice) {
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
                    showHint("摄像头启动异常，请返回手动填写")
                }
            }, bgHandler)
        } catch (_: Exception) {
            showHint("无法打开摄像头，请检查权限或手动填写")
        }
    }

    private fun startPreviewSession(camera: CameraDevice) {
        val st = textureView.surfaceTexture ?: return
        val reader = imageReader ?: return
        try {
            st.setDefaultBufferSize(1280, 720)
            val previewSurface = Surface(st)
            val builder = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                addTarget(previewSurface)
                addTarget(reader.surface)
                set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
                set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
                if (torchOn && hasFlash) {
                    set(CaptureRequest.FLASH_MODE, CaptureRequest.FLASH_MODE_TORCH)
                }
            }
            previewRequestBuilder = builder
            @Suppress("DEPRECATION")
            camera.createCaptureSession(
                listOf(previewSurface, reader.surface),
                object : CameraCaptureSession.StateCallback() {
                    override fun onConfigured(session: CameraCaptureSession) {
                        if (cameraDevice == null) return
                        captureSession = session
                        try {
                            session.setRepeatingRequest(builder.build(), null, bgHandler)
                        } catch (_: Exception) {
                        }
                    }

                    override fun onConfigureFailed(session: CameraCaptureSession) {
                        showHint("预览初始化失败，请返回手动填写")
                    }
                },
                bgHandler
            )
        } catch (_: Exception) {
            showHint("相机预览启动失败")
        }
    }

    private fun toggleTorch() {
        if (!hasFlash) return
        val session = captureSession ?: return
        val builder = previewRequestBuilder ?: return
        torchOn = !torchOn
        torchBtn.text = if (torchOn) "关闭手电" else "手电筒"
        try {
            builder.set(
                CaptureRequest.FLASH_MODE,
                if (torchOn) CaptureRequest.FLASH_MODE_TORCH else CaptureRequest.FLASH_MODE_OFF
            )
            session.setRepeatingRequest(builder.build(), null, bgHandler)
        } catch (_: Exception) {
        }
    }

    private fun closeCamera() {
        try { captureSession?.close() } catch (_: Exception) {}
        captureSession = null
        try { cameraDevice?.close() } catch (_: Exception) {}
        cameraDevice = null
        try { imageReader?.close() } catch (_: Exception) {}
        imageReader = null
    }

    private fun pickBestSize(sizes: List<Size>, targetW: Int, targetH: Int): Size {
        if (sizes.isEmpty()) return Size(targetW, targetH)
        return sizes.minByOrNull { s ->
            val dw = s.width - targetW
            val dh = s.height - targetH
            dw * dw + dh * dh
        } ?: Size(targetW, targetH)
    }

    private fun showHint(msg: String) {
        mainHandler.post { hintText.text = msg }
    }

    private fun vibrateSuccess() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val vm = getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as VibratorManager
                vm.defaultVibrator.vibrate(VibrationEffect.createOneShot(32, VibrationEffect.DEFAULT_AMPLITUDE))
            } else {
                @Suppress("DEPRECATION")
                val v = getSystemService(Context.VIBRATOR_SERVICE) as Vibrator
                v.vibrate(VibrationEffect.createOneShot(32, VibrationEffect.DEFAULT_AMPLITUDE))
            }
        } catch (_: Exception) {
        }
    }

    private fun makePillButton(label: String, onClick: () -> Unit): Button {
        val bg = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(999).toFloat()
            setColor(Color.parseColor("#66000000"))
        }
        return Button(this).apply {
            text = label
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            isAllCaps = false
            background = bg
            minHeight = dp(38)
            minimumHeight = dp(38)
            minWidth = 0
            minimumWidth = 0
            setPadding(dp(16), dp(6), dp(16), dp(6))
            setOnClickListener { onClick() }
        }
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    private class MrzOverlayView(context: Context) : View(context) {
        private val maskPaint = Paint().apply { color = Color.parseColor("#88000000") }
        private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#ACC8FF")
            style = Paint.Style.STROKE
            strokeWidth = 3f * context.resources.displayMetrics.density
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val w = width.toFloat()
            val h = height.toFloat()
            val boxW = w * 0.90f
            val boxH = (boxW * 0.34f).coerceAtMost(h * 0.28f)
            val left = (w - boxW) / 2f
            val top = (h - boxH) / 2f
            val right = left + boxW
            val bottom = top + boxH
            val r = 14f * resources.displayMetrics.density

            canvas.drawRect(0f, 0f, w, top, maskPaint)
            canvas.drawRect(0f, bottom, w, h, maskPaint)
            canvas.drawRect(0f, top, left, bottom, maskPaint)
            canvas.drawRect(right, top, w, bottom, maskPaint)
            canvas.drawRoundRect(RectF(left, top, right, bottom), r, r, borderPaint)
        }
    }

    companion object {
        const val EXTRA_DOC_NO = "mrz_doc_no"
        const val EXTRA_BIRTH_DATE = "mrz_birth_date"
        const val EXTRA_EXPIRY_DATE = "mrz_expiry_date"
        const val EXTRA_MRZ_FORMAT = "mrz_format"
    }
}
