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
 * Encapsulates all 13 ActivityResult launchers (SAF file pickers, media/QR pickers,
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

    private val m1DictImportLauncher =
        activity.registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            isPickingExternal = false
            if (uri == null || isLockedOnPickerReturn()) {
                dispatchEvent("onM1KeyDictFile", JSONObject().put("ok", false).put("cancel", true).toString())
                return@registerForActivityResult
            }
            executeSafe(bgExecutor, "bg") {
                val payload = ExternalFileIoHelper.importM1Dict(activity.contentResolver, uri, storeProvider())
                dispatchEvent("onM1KeyDictFile", payload.toString())
            }
        }

    private val m1DictExportLauncher =
        activity.registerForActivityResult(ActivityResultContracts.CreateDocument("text/plain")) { uri ->
            isPickingExternal = false
            if (uri == null || isLockedOnPickerReturn()) {
                dispatchEvent("onM1KeyDictFile", JSONObject().put("ok", false).put("cancel", true).toString())
                return@registerForActivityResult
            }
            executeSafe(bgExecutor, "bg") {
                val payload = ExternalFileIoHelper.exportM1Dict(activity.contentResolver, uri, storeProvider())
                dispatchEvent("onM1KeyDictFile", payload.toString())
            }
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

    private val mfdExportLauncher =
        activity.registerForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
            isPickingExternal = false
            val bytes = pendingMfdExportBytes
            pendingMfdExportBytes = null
            if (uri == null || bytes == null || isLockedOnPickerReturn()) {
                dispatchEvent("onMfdFile", JSONObject().put("cancel", true).toString())
                return@registerForActivityResult
            }
            executeSafe(bgExecutor, "bg") {
                val res = ExternalFileIoHelper.exportMfd(activity.contentResolver, uri, bytes)
                dispatchEvent("onMfdFile", res.toString())
            }
        }

    private val mfdImportLauncher =
        activity.registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            isPickingExternal = false
            if (uri == null || isLockedOnPickerReturn()) {
                dispatchEvent("onMfdFile", JSONObject().put("cancel", true).toString())
                return@registerForActivityResult
            }
            executeSafe(bgExecutor, "bg") {
                val res = ExternalFileIoHelper.importMfd(activity.contentResolver, uri)
                dispatchEvent("onMfdFile", res.toString())
            }
        }

    private val ntagBinExportLauncher =
        activity.registerForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
            isPickingExternal = false
            val bytes = pendingNtagBinExportBytes
            pendingNtagBinExportBytes = null
            if (uri == null || bytes == null || isLockedOnPickerReturn()) {
                dispatchEvent("onNtagBinFile", JSONObject().put("cancel", true).toString())
                return@registerForActivityResult
            }
            executeSafe(bgExecutor, "ntagBinExport") {
                val res = ExternalFileIoHelper.exportNtagBin(activity.contentResolver, uri, bytes)
                dispatchEvent("onNtagBinFile", res.toString())
            }
        }

    private val ntagBinImportLauncher =
        activity.registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            isPickingExternal = false
            if (uri == null || isLockedOnPickerReturn()) {
                dispatchEvent("onNtagBinFile", JSONObject().put("cancel", true).toString())
                return@registerForActivityResult
            }
            executeSafe(bgExecutor, "ntagBinImport") {
                val res = ExternalFileIoHelper.importNtagBin(activity.contentResolver, uri)
                dispatchEvent("onNtagBinFile", res.toString())
            }
        }

    private val serialCsvExportLauncher =
        activity.registerForActivityResult(ActivityResultContracts.CreateDocument("text/csv")) { uri ->
            isPickingExternal = false
            val text = pendingCsvExportText
            pendingCsvExportText = null
            if (uri == null || text == null || isLockedOnPickerReturn()) {
                dispatchEvent("onSerialCsvFile", JSONObject().put("cancel", true).toString())
                return@registerForActivityResult
            }
            executeSafe(bgExecutor, "csvExport") {
                val res = ExternalFileIoHelper.exportSerialCsv(activity.contentResolver, uri, text)
                dispatchEvent("onSerialCsvFile", res.toString())
            }
        }

    private val serialCsvImportLauncher =
        activity.registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            isPickingExternal = false
            if (uri == null || isLockedOnPickerReturn()) {
                dispatchEvent("onSerialCsvFile", JSONObject().put("cancel", true).toString())
                return@registerForActivityResult
            }
            executeSafe(bgExecutor, "csvImport") {
                val res = ExternalFileIoHelper.importSerialCsv(activity.contentResolver, uri)
                dispatchEvent("onSerialCsvFile", res.toString())
            }
        }

    fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                activity,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                activity.runOnUiThread {
                    isPickingExternal = true
                    try {
                        notificationPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                    } catch (e: Exception) {
                        isPickingExternal = false
                        Log.w(TAG, "POST_NOTIFICATIONS launch failed", e)
                    }
                }
            }
        }
    }

    fun launchCardImagePicker(target: String) {
        pendingImageTarget = if (target == "edit") "edit" else "create"
        isPickingExternal = true
        activity.runOnUiThread {
            try {
                imagePickerLauncher.launch("image/*")
            } catch (_: Exception) {
                isPickingExternal = false
                dispatchEvent(
                    "onCardImagePicked",
                    JSONObject().put("target", pendingImageTarget).put("ok", false).toString()
                )
            }
        }
    }

    fun launchM1DictImport() {
        isPickingExternal = true
        activity.runOnUiThread {
            try {
                m1DictImportLauncher.launch(arrayOf("*/*"))
            } catch (_: Exception) {
                isPickingExternal = false
                dispatchEvent("onM1KeyDictFile", JSONObject().put("ok", false).put("message", "无法打开文件选择器").toString())
            }
        }
    }

    fun launchM1DictExport() {
        isPickingExternal = true
        activity.runOnUiThread {
            try {
                m1DictExportLauncher.launch("nfcvault-m1-keys.dic")
            } catch (_: Exception) {
                isPickingExternal = false
                dispatchEvent("onM1KeyDictFile", JSONObject().put("ok", false).put("message", "无法打开文件保存器").toString())
            }
        }
    }

    fun launchQrImagePicker() {
        isPickingExternal = true
        activity.runOnUiThread {
            try {
                qrPickerLauncher.launch("image/*")
            } catch (_: Exception) {
                isPickingExternal = false
                dispatchEvent(
                    "onQrImage",
                    JSONObject().put("error", "无法打开相册，请粘贴分享码").toString()
                )
            }
        }
    }

    fun launchQrScanner() {
        activity.runOnUiThread {
            if (ContextCompat.checkSelfPermission(activity, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                startQrScanActivityInternal()
            } else {
                isPickingExternal = true
                try {
                    cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                } catch (_: Exception) {
                    isPickingExternal = false
                    dispatchEvent(
                        "onQrImage",
                        JSONObject().put("error", "无法请求相机权限，请改用相册选图").toString()
                    )
                }
            }
        }
    }

    private fun startQrScanActivityInternal() {
        isPickingExternal = true
        try {
            qrScanLauncher.launch(Intent(activity, QrScanActivity::class.java))
        } catch (_: Exception) {
            isPickingExternal = false
            dispatchEvent(
                "onQrImage",
                JSONObject().put("error", "无法启动扫码页面，请改用相册选图").toString()
            )
        }
    }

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
        activity.runOnUiThread {
            pendingMfdExportBytes = bytes
            isPickingExternal = true
            try {
                mfdExportLauncher.launch(fileName.ifBlank { "mifare-${System.currentTimeMillis()}.mfd" })
            } catch (_: Exception) {
                isPickingExternal = false
                pendingMfdExportBytes = null
                dispatchEvent("onMfdFile", JSONObject().put("ok", false).put("message", "无法打开文件保存器").toString())
            }
        }
    }

    fun launchMfdImport() {
        activity.runOnUiThread {
            isPickingExternal = true
            try {
                mfdImportLauncher.launch(arrayOf("*/*"))
            } catch (_: Exception) {
                isPickingExternal = false
                dispatchEvent("onMfdFile", JSONObject().put("ok", false).put("message", "无法打开文件选择器").toString())
            }
        }
    }

    fun launchNtagBinExport(dumpBase64: String, fileName: String) {
        val bytes = try { Base64.decode(dumpBase64, Base64.DEFAULT) } catch (_: Exception) { null }
        if (bytes == null || bytes.isEmpty()) {
            dispatchEvent("onNtagBinFile", JSONObject().put("ok", false).put("message", "暂无可导出的 NTAG 转储数据").toString())
            return
        }
        activity.runOnUiThread {
            pendingNtagBinExportBytes = bytes
            isPickingExternal = true
            try {
                ntagBinExportLauncher.launch(fileName.ifBlank { "ntag-${System.currentTimeMillis()}.bin" })
            } catch (_: Exception) {
                isPickingExternal = false
                pendingNtagBinExportBytes = null
                dispatchEvent("onNtagBinFile", JSONObject().put("ok", false).put("message", "无法打开文件保存器").toString())
            }
        }
    }

    fun launchNtagBinImport() {
        activity.runOnUiThread {
            isPickingExternal = true
            try {
                ntagBinImportLauncher.launch(arrayOf("*/*"))
            } catch (_: Exception) {
                isPickingExternal = false
                dispatchEvent("onNtagBinFile", JSONObject().put("ok", false).put("message", "无法打开文件选择器").toString())
            }
        }
    }

    fun launchSerialCsvExport(csvText: String, fileName: String) {
        if (csvText.isBlank()) {
            dispatchEvent("onSerialCsvFile", JSONObject().put("ok", false).put("message", "暂无可导出的清单条目").toString())
            return
        }
        activity.runOnUiThread {
            pendingCsvExportText = csvText
            isPickingExternal = true
            try {
                serialCsvExportLauncher.launch(fileName.ifBlank { "nfcvault-batch-${System.currentTimeMillis()}.csv" })
            } catch (_: Exception) {
                isPickingExternal = false
                pendingCsvExportText = null
                dispatchEvent("onSerialCsvFile", JSONObject().put("ok", false).put("message", "无法打开文件保存器").toString())
            }
        }
    }

    fun launchSerialCsvImport() {
        activity.runOnUiThread {
            isPickingExternal = true
            try {
                serialCsvImportLauncher.launch(arrayOf("text/*", "application/vnd.ms-excel", "*/*"))
            } catch (_: Exception) {
                isPickingExternal = false
                dispatchEvent("onSerialCsvFile", JSONObject().put("ok", false).put("message", "无法打开文件选择器").toString())
            }
        }
    }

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
