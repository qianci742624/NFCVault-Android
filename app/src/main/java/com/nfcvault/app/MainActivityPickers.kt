package com.nfcvault.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.util.Base64
import android.util.Log
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.util.concurrent.ExecutorService

/**
 * Encapsulates all 15 ActivityResult launchers (SAF file pickers, media/QR pickers,
 * camera/notification permission prompts) and archive export/preview/merge workflows
 * extracted from MainActivity. Must be instantiated before Activity STARTED state.
 */
internal class MainActivityPickers(
    private val activity: AppCompatActivity,
    private val storeProvider: () -> VaultStore,
    private val imageStoreProvider: () -> CardImageStore,
    private val archiveProvider: () -> VaultArchive,
    private val nfcControllerProvider: () -> NfcSessionController,
    private val appLockProvider: () -> AppLockManager,
    private val bgExecutor: ExecutorService,
    private val executeSafe: (ExecutorService, String, () -> Unit) -> Boolean,
    private val dispatchEvent: (String, String) -> Unit,
) {
    @Volatile var isPickingExternal: Boolean = false
    @Volatile private var pendingImageTarget: String = "create"
    private var archivePass: CharArray? = null
    @Volatile private var pendingMfdExportBytes: ByteArray? = null
    @Volatile private var pendingNtagBinExportBytes: ByteArray? = null
    @Volatile private var pendingCsvExportText: String? = null

    fun clearPendingBuffers() {
        archivePass?.fill(' ')
        archivePass = null
        pendingMfdExportBytes = null
        pendingNtagBinExportBytes = null
        pendingCsvExportText = null
    }

    private fun isLockedOnPickerReturn(): Boolean {
        if (!appLockProvider().needsUnlockOnResume()) return false
        clearPendingBuffers()
        return true
    }

    private fun registerFileImport(
        eventName: String,
        executorLabel: String,
        cancelPayload: JSONObject = JSONObject().put("cancel", true),
        work: (Uri) -> JSONObject,
    ) = activity.registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        isPickingExternal = false
        if (uri == null || isLockedOnPickerReturn()) {
            dispatchEvent(eventName, cancelPayload.toString())
            return@registerForActivityResult
        }
        executeSafe(bgExecutor, executorLabel) {
            dispatchEvent(eventName, work(uri).toString())
        }
    }

    private fun <T> registerFileExport(
        mimeType: String,
        eventName: String,
        executorLabel: String,
        takePending: () -> T?,
        cancelPayload: JSONObject = JSONObject().put("cancel", true),
        work: (Uri, T) -> JSONObject,
    ) = activity.registerForActivityResult(ActivityResultContracts.CreateDocument(mimeType)) { uri ->
        isPickingExternal = false
        val pending = takePending()
        if (uri == null || pending == null || isLockedOnPickerReturn()) {
            dispatchEvent(eventName, cancelPayload.toString())
            return@registerForActivityResult
        }
        executeSafe(bgExecutor, executorLabel) {
            dispatchEvent(eventName, work(uri, pending).toString())
        }
    }

    private fun launchExternal(
        onError: () -> Unit,
        launch: () -> Unit,
    ) {
        activity.runOnUiThread {
            isPickingExternal = true
            try {
                launch()
            } catch (_: Exception) {
                isPickingExternal = false
                onError()
            }
        }
    }

    private val m1DictCancel = JSONObject().put("ok", false).put("cancel", true)

    private val m1DictImportLauncher = registerFileImport("onM1KeyDictFile", "bg", m1DictCancel) { uri ->
        ExternalFileIoHelper.importM1Dict(activity.contentResolver, uri, storeProvider())
    }

    private val m1DictExportLauncher = registerFileExport(
        mimeType = "text/plain",
        eventName = "onM1KeyDictFile",
        executorLabel = "bg",
        takePending = { Unit },
        cancelPayload = m1DictCancel,
    ) { uri, _ ->
        ExternalFileIoHelper.exportM1Dict(activity.contentResolver, uri, storeProvider())
    }

    private val notificationPermLauncher =
        activity.registerForActivityResult(ActivityResultContracts.RequestPermission()) {
            isPickingExternal = false
            nfcControllerProvider().syncKeepAliveAsync()
        }

    private val imagePickerLauncher =
        activity.registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
            isPickingExternal = false
            val target = pendingImageTarget
            if (uri == null || isLockedOnPickerReturn()) {
                dispatchEvent(
                    "onCardImagePicked",
                    JSONObject().put("target", target).put("cancelled", true).toString()
                )
                return@registerForActivityResult
            }
            executeSafe(bgExecutor, "bg") {
                val fileName = imageStoreProvider().importFromUri(uri)
                val payload = JSONObject().apply {
                    put("target", target)
                    put("ok", fileName != null)
                    put("fileName", fileName ?: "")
                    put("url", if (fileName != null) "/card-bg/$fileName" else "")
                }
                dispatchEvent("onCardImagePicked", payload.toString())
            }
        }

    private val qrPickerLauncher =
        activity.registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
            isPickingExternal = false
            if (uri == null || isLockedOnPickerReturn()) {
                dispatchEvent("onQrImage", "{}")
                return@registerForActivityResult
            }
            executeSafe(bgExecutor, "bg") {
                val payload = try {
                    JSONObject().put("code", QrReader.read(activity.contentResolver, uri))
                } catch (_: Exception) {
                    JSONObject().put("error", "未识别到卡片分享码，请选择清晰的二维码图片")
                }
                dispatchEvent("onQrImage", payload.toString())
            }
        }

    private val qrScanLauncher =
        activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            isPickingExternal = false
            if (isLockedOnPickerReturn()) return@registerForActivityResult
            when (result.resultCode) {
                AppCompatActivity.RESULT_OK -> {
                    val code = result.data?.getStringExtra(QrScanActivity.EXTRA_QR_CODE).orEmpty()
                    if (code.isNotEmpty()) {
                        dispatchEvent("onQrImage", JSONObject().put("code", code).toString())
                    }
                }
                QrScanActivity.RESULT_PICK_GALLERY -> {
                    launchQrImagePicker()
                }
            }
        }

    private val cameraPermissionLauncher =
        activity.registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (isLockedOnPickerReturn()) {
                isPickingExternal = false
                return@registerForActivityResult
            }
            if (granted) {
                startQrScanActivityInternal()
            } else {
                isPickingExternal = false
                dispatchEvent(
                    "onQrImage",
                    JSONObject().put("error", "未授予相机权限，可在系统设置开启或改用相册选图").toString()
                )
            }
        }

    private val archiveExportLauncher =
        activity.registerForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
            isPickingExternal = false
            if (isLockedOnPickerReturn()) {
                dispatchEvent("onArchive", JSONObject().put("cancel", true).toString())
                return@registerForActivityResult
            }
            handleArchiveUri(exporting = true, uri = uri)
        }

    private val archiveImportLauncher =
        activity.registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            isPickingExternal = false
            if (isLockedOnPickerReturn()) {
                dispatchEvent("onArchive", JSONObject().put("cancel", true).toString())
                return@registerForActivityResult
            }
            handleArchiveUri(exporting = false, uri = uri)
        }

    private val mfdExportLauncher = registerFileExport(
        mimeType = "application/octet-stream",
        eventName = "onMfdFile",
        executorLabel = "bg",
        takePending = { pendingMfdExportBytes.also { pendingMfdExportBytes = null } },
    ) { uri, bytes ->
        ExternalFileIoHelper.exportMfd(activity.contentResolver, uri, bytes)
    }

    private val mfdImportLauncher = registerFileImport("onMfdFile", "bg") { uri ->
        ExternalFileIoHelper.importMfd(activity.contentResolver, uri)
    }

    private val ntagBinExportLauncher = registerFileExport(
        mimeType = "application/octet-stream",
        eventName = "onNtagBinFile",
        executorLabel = "ntagBinExport",
        takePending = { pendingNtagBinExportBytes.also { pendingNtagBinExportBytes = null } },
    ) { uri, bytes ->
        ExternalFileIoHelper.exportNtagBin(activity.contentResolver, uri, bytes)
    }

    private val ntagBinImportLauncher = registerFileImport("onNtagBinFile", "ntagBinImport") { uri ->
        ExternalFileIoHelper.importNtagBin(activity.contentResolver, uri)
    }

    private val serialCsvExportLauncher = registerFileExport(
        mimeType = "text/csv",
        eventName = "onSerialCsvFile",
        executorLabel = "csvExport",
        takePending = { pendingCsvExportText.also { pendingCsvExportText = null } },
    ) { uri, text ->
        ExternalFileIoHelper.exportSerialCsv(activity.contentResolver, uri, text)
    }

    private val serialCsvImportLauncher = registerFileImport("onSerialCsvFile", "csvImport") { uri ->
        ExternalFileIoHelper.importSerialCsv(activity.contentResolver, uri)
    }

    fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                activity,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                launchExternal(
                    onError = { Log.w(TAG, "POST_NOTIFICATIONS launch failed") },
                    launch = { notificationPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS) },
                )
            }
        }
    }

    fun launchCardImagePicker(target: String) {
        pendingImageTarget = if (target == "edit") "edit" else "create"
        launchExternal(
            onError = {
                dispatchEvent(
                    "onCardImagePicked",
                    JSONObject().put("target", pendingImageTarget).put("ok", false).toString()
                )
            },
            launch = { imagePickerLauncher.launch("image/*") },
        )
    }

    fun launchM1DictImport() = launchExternal(
        onError = { dispatchEvent("onM1KeyDictFile", JSONObject().put("ok", false).put("message", "无法打开文件选择器").toString()) },
        launch = { m1DictImportLauncher.launch(arrayOf("*/*")) },
    )

    fun launchM1DictExport() = launchExternal(
        onError = { dispatchEvent("onM1KeyDictFile", JSONObject().put("ok", false).put("message", "无法打开文件保存器").toString()) },
        launch = { m1DictExportLauncher.launch("nfcvault-m1-keys.dic") },
    )

    fun launchQrImagePicker() = launchExternal(
        onError = { dispatchEvent("onQrImage", JSONObject().put("error", "无法打开相册，请粘贴分享码").toString()) },
        launch = { qrPickerLauncher.launch("image/*") },
    )

    fun launchQrScanner() {
        activity.runOnUiThread {
            if (ContextCompat.checkSelfPermission(activity, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                startQrScanActivityInternal()
            } else {
                launchExternal(
                    onError = { dispatchEvent("onQrImage", JSONObject().put("error", "无法请求相机权限，请改用相册选图").toString()) },
                    launch = { cameraPermissionLauncher.launch(Manifest.permission.CAMERA) },
                )
            }
        }
    }

    private fun startQrScanActivityInternal() = launchExternal(
        onError = { dispatchEvent("onQrImage", JSONObject().put("error", "无法启动扫码页面，请改用相册选图").toString()) },
        launch = { qrScanLauncher.launch(Intent(activity, QrScanActivity::class.java)) },
    )

    fun launchArchivePicker(export: Boolean, password: String) {
        activity.runOnUiThread {
            if (archivePass != null) {
                dispatchEvent("onArchive", JSONObject().put("cancel", true).toString())
                return@runOnUiThread
            }
            archivePass = password.toCharArray()
            isPickingExternal = true
            try {
                if (export) {
                    archiveExportLauncher.launch("NFCVault-${System.currentTimeMillis()}.nfcv")
                } else {
                    archiveImportLauncher.launch(arrayOf("*/*"))
                }
            } catch (_: Exception) {
                isPickingExternal = false
                archivePass?.fill(' ')
                archivePass = null
                dispatchEvent("onArchive", JSONObject().put("error", "无法打开系统文件选择器").toString())
            }
        }
    }

    fun launchMfdExport(dumpBase64: String, fileName: String) {
        val bytes = try { Base64.decode(dumpBase64, Base64.DEFAULT) } catch (_: Exception) { null }
        if (bytes == null || bytes.isEmpty()) {
            dispatchEvent("onMfdFile", JSONObject().put("ok", false).put("message", "无有效 Dump 数据可导出").toString())
            return
        }
        launchExternal(
            onError = {
                pendingMfdExportBytes = null
                dispatchEvent("onMfdFile", JSONObject().put("ok", false).put("message", "无法打开文件保存器").toString())
            },
            launch = {
                pendingMfdExportBytes = bytes
                mfdExportLauncher.launch(fileName.ifBlank { "mifare-${System.currentTimeMillis()}.mfd" })
            },
        )
    }

    fun launchMfdImport() = launchExternal(
        onError = { dispatchEvent("onMfdFile", JSONObject().put("ok", false).put("message", "无法打开文件选择器").toString()) },
        launch = { mfdImportLauncher.launch(arrayOf("*/*")) },
    )

    fun launchNtagBinExport(dumpBase64: String, fileName: String) {
        val bytes = try { Base64.decode(dumpBase64, Base64.DEFAULT) } catch (_: Exception) { null }
        if (bytes == null || bytes.isEmpty()) {
            dispatchEvent("onNtagBinFile", JSONObject().put("ok", false).put("message", "暂无可导出的 NTAG 转储数据").toString())
            return
        }
        launchExternal(
            onError = {
                pendingNtagBinExportBytes = null
                dispatchEvent("onNtagBinFile", JSONObject().put("ok", false).put("message", "无法打开文件保存器").toString())
            },
            launch = {
                pendingNtagBinExportBytes = bytes
                ntagBinExportLauncher.launch(fileName.ifBlank { "ntag-${System.currentTimeMillis()}.bin" })
            },
        )
    }

    fun launchNtagBinImport() = launchExternal(
        onError = { dispatchEvent("onNtagBinFile", JSONObject().put("ok", false).put("message", "无法打开文件选择器").toString()) },
        launch = { ntagBinImportLauncher.launch(arrayOf("*/*")) },
    )

    fun launchSerialCsvExport(csvText: String, fileName: String) {
        if (csvText.isBlank()) {
            dispatchEvent("onSerialCsvFile", JSONObject().put("ok", false).put("message", "暂无可导出的清单条目").toString())
            return
        }
        launchExternal(
            onError = {
                pendingCsvExportText = null
                dispatchEvent("onSerialCsvFile", JSONObject().put("ok", false).put("message", "无法打开文件保存器").toString())
            },
            launch = {
                pendingCsvExportText = csvText
                serialCsvExportLauncher.launch(fileName.ifBlank { "nfcvault-batch-${System.currentTimeMillis()}.csv" })
            },
        )
    }

    fun launchSerialCsvImport() = launchExternal(
        onError = { dispatchEvent("onSerialCsvFile", JSONObject().put("ok", false).put("message", "无法打开文件选择器").toString()) },
        launch = { serialCsvImportLauncher.launch(arrayOf("text/*", "application/vnd.ms-excel", "*/*")) },
    )

    fun finishArchiveMerge(commit: Boolean) {
        if (!commit) {
            executeSafe(bgExecutor, "archive.discard") { archiveProvider().discard(VaultArchive.SOURCE_LOCAL) }
            return
        }
        runArchiveWork { JSONObject().put("merged", archiveProvider().merge(VaultArchive.SOURCE_LOCAL)) }
    }

    private fun handleArchiveUri(exporting: Boolean, uri: Uri?) {
        val password = archivePass ?: run {
            dispatchEvent("onArchive", JSONObject().put("cancel", true).toString())
            return
        }
        archivePass = null
        if (uri == null || uri.scheme != "content") {
            password.fill(' ')
            dispatchEvent("onArchive", JSONObject().put("cancel", true).toString())
            return
        }
        runArchiveWork {
            try {
                if (exporting) {
                    val res = archiveProvider().export(uri, password)
                    JSONObject().put("exported", res.exported).put("skippedImages", res.skippedImages)
                } else {
                    archiveProvider().preview(uri, password)
                }
            } finally {
                password.fill(' ')
            }
        }
    }

    private fun runArchiveWork(block: () -> JSONObject) {
        executeSafe(bgExecutor, "bg") {
            val data = try {
                block()
            } catch (e: Exception) {
                JSONObject().put(
                    "error",
                    when {
                        e is javax.crypto.BadPaddingException -> "密码错误或文件受损"
                        e.message == "备份超过 16 MiB 上限" -> e.message
                        !e.message.isNullOrBlank() -> e.message
                        else -> "操作未完成，请检查文件、密码、空间或卡包变动"
                    }
                )
            } catch (_: StackOverflowError) {
                JSONObject().put("error", "文件格式无效")
            }
            dispatchEvent("onArchive", data.toString())
        }
    }

    companion object {
        private const val TAG = "MainActivityPickers"
    }
}
