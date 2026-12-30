package com.nfcvault.app

import java.util.concurrent.ExecutorService
import java.util.concurrent.atomic.AtomicLong
import org.json.JSONObject

/**
 * Coordinates WebDAV encrypted upload, preview-before-merge download, and
 * lock-safe opId cancellation state extracted from [VaultWebBridge].
 * Preserves exact `onWebDavResult` event contracts and routes local discard/merge
 * onto [bgExecutor] so slow network calls on [webDavExecutor] never block local actions.
 */
internal class WebDavBridgeDelegate(
    private val activity: MainActivity,
    private val webDavManager: WebDavSyncManager,
    private val archive: VaultArchive,
    private val bgExecutor: ExecutorService,
    private val webDavExecutor: ExecutorService,
    private val isAppLocked: () -> Boolean,
) {
    private val uploadOpSeq = AtomicLong(0L)
    private val downloadOpSeq = AtomicLong(0L)
    private val webDavRestoreLock = Any()
    @Volatile private var pendingDownloadOpId: Long = 0L
    private var settledDownloadOpId: Long = 0L

    fun syncUploadAsync(): Long {
        val opId = uploadOpSeq.incrementAndGet()
        val accepted = activity.executeSafe(webDavExecutor, "bridge.webdav.upload") {
            if (isAppLocked()) {
                activity.dispatchEvent(
                    "onWebDavResult",
                    JSONObject()
                        .put("ok", false)
                        .put("opType", "upload")
                        .put("opId", opId)
                        .put("message", "应用已锁定，已取消云端上传")
                        .toString()
                )
                return@executeSafe
            }
            val snapshotJson = try {
                archive.buildSnapshotWithImagesJson()
            } catch (e: Throwable) {
                activity.dispatchEvent(
                    "onWebDavResult",
                    JSONObject()
                        .put("ok", false)
                        .put("opType", "upload")
                        .put("opId", opId)
                        .put("message", e.message ?: "本地卡库读取异常，已阻止上传以防覆盖云端备份")
                        .toString()
                )
                return@executeSafe
            }
            val res = webDavManager.uploadEncrypted(snapshotJson)
            res.put("opType", "upload")
            res.put("opId", opId)
            activity.dispatchEvent("onWebDavResult", res.toString())
        }
        return if (accepted) opId else 0L
    }

    fun syncDownloadAsync(): Boolean {
        val opId = synchronized(webDavRestoreLock) {
            val next = downloadOpSeq.incrementAndGet()
            pendingDownloadOpId = next
            next
        }
        val accepted = activity.executeSafe(webDavExecutor, "bridge.webdav.download") {
            if (isAppLocked()) {
                if (clearIfCurrent(opId)) {
                    archive.discard(VaultArchive.SOURCE_WEBDAV, opId)
                    activity.dispatchEvent(
                        "onWebDavResult",
                        JSONObject()
                            .put("ok", false)
                            .put("opType", "download")
                            .put("opId", opId)
                            .put("cancelled", true)
                            .put("message", "应用已锁定，已取消云端恢复")
                            .toString()
                    )
                }
                return@executeSafe
            }
            val (plainJson, err) = webDavManager.downloadDecryptedJson()
            if (plainJson == null) {
                if (clearIfCurrent(opId)) {
                    archive.discard(VaultArchive.SOURCE_WEBDAV, opId)
                    activity.dispatchEvent(
                        "onWebDavResult",
                        JSONObject()
                            .put("ok", false)
                            .put("opType", "download")
                            .put("opId", opId)
                            .put("message", err)
                            .toString()
                    )
                }
                return@executeSafe
            }
            try {
                if (isAppLocked()) {
                    if (clearIfCurrent(opId)) {
                        archive.discard(VaultArchive.SOURCE_WEBDAV, opId)
                        activity.dispatchEvent(
                            "onWebDavResult",
                            JSONObject()
                                .put("ok", false)
                                .put("opType", "download")
                                .put("opId", opId)
                                .put("cancelled", true)
                                .put("message", "应用已锁定，已取消云端恢复，请解锁后重新拉取")
                                .toString()
                        )
                    }
                    return@executeSafe
                }
                val prepared = archive.preparePreviewFromJson(plainJson)
                val published = synchronized(webDavRestoreLock) {
                    if (pendingDownloadOpId != opId) {
                        false
                    } else {
                        archive.publishPreparedPreview(VaultArchive.SOURCE_WEBDAV, prepared, opId) {
                            pendingDownloadOpId == opId
                        }
                    }
                }
                if (!published) return@executeSafe
                val preview = buildPreviewEventPayload(prepared.previewJson, opId)
                activity.dispatchEvent("onWebDavResult", preview.toString())
            } catch (e: Throwable) {
                if (clearIfCurrent(opId)) {
                    archive.discard(VaultArchive.SOURCE_WEBDAV, opId)
                    activity.dispatchEvent(
                        "onWebDavResult",
                        JSONObject()
                            .put("ok", false)
                            .put("opType", "download")
                            .put("opId", opId)
                            .put(
                                "message",
                                if (e is StackOverflowError) "云端备份 JSON 嵌套过深，已拦截"
                                else (e.message ?: "云端备份格式无效，无法预览")
                            )
                            .toString()
                    )
                }
            }
        }
        if (!accepted) {
            synchronized(webDavRestoreLock) {
                if (pendingDownloadOpId == opId) pendingDownloadOpId = 0L
            }
        }
        return accepted
    }

    private fun clearIfCurrent(opId: Long): Boolean = synchronized(webDavRestoreLock) {
        if (pendingDownloadOpId == opId) {
            pendingDownloadOpId = 0L
            true
        } else {
            false
        }
    }

    private fun claimActiveRestoreOpId(requestedOpId: Long): Long = synchronized(webDavRestoreLock) {
        val claimed = resolveClaimableOpId(
            activeOpId = pendingDownloadOpId,
            settledOpId = settledDownloadOpId,
            requestedOpId = requestedOpId,
        )
        if (claimed <= 0L) return 0L
        settledDownloadOpId = claimed
        pendingDownloadOpId = 0L
        claimed
    }

    fun discardOnLockedRestore(requestedOpId: Long): Boolean {
        val opId = claimActiveRestoreOpId(requestedOpId)
        if (opId <= 0L) return false
        val accepted = activity.executeSafe(bgExecutor, "webdav.discard.locked") {
            archive.discard(VaultArchive.SOURCE_WEBDAV, opId)
            activity.dispatchEvent(
                "onWebDavResult",
                JSONObject()
                    .put("ok", false)
                    .put("opType", "download")
                    .put("opId", opId)
                    .put("cancelled", true)
                    .put("message", "应用已锁定，已取消云端恢复，请解锁后重新拉取")
                    .toString()
            )
        }
        if (!accepted) {
            archive.discard(VaultArchive.SOURCE_WEBDAV, opId)
        }
        return true
    }

    fun finishRestore(commit: Boolean, requestedOpId: Long): Boolean {
        if (isAppLocked()) return discardOnLockedRestore(requestedOpId)
        val opId = claimActiveRestoreOpId(requestedOpId)
        if (opId <= 0L) return false
        if (!commit) {
            val accepted = activity.executeSafe(bgExecutor, "webdav.discard") {
                archive.discard(VaultArchive.SOURCE_WEBDAV, opId)
                activity.dispatchEvent(
                    "onWebDavResult",
                    JSONObject()
                        .put("ok", true)
                        .put("opType", "download")
                        .put("opId", opId)
                        .put("cancelled", true)
                        .put("message", "已取消云端恢复")
                        .toString()
                )
            }
            if (!accepted) {
                archive.discard(VaultArchive.SOURCE_WEBDAV, opId)
            }
            return accepted
        }
        val accepted = activity.executeSafe(bgExecutor, "webdav.merge") {
            if (isAppLocked()) {
                archive.discard(VaultArchive.SOURCE_WEBDAV, opId)
                activity.dispatchEvent(
                    "onWebDavResult",
                    JSONObject()
                        .put("ok", false)
                        .put("opType", "download")
                        .put("opId", opId)
                        .put("cancelled", true)
                        .put("message", "应用已锁定，已取消云端恢复，请解锁后重新拉取")
                        .toString()
                )
                return@executeSafe
            }
            try {
                val merged = archive.merge(VaultArchive.SOURCE_WEBDAV, opId)
                activity.dispatchEvent(
                    "onWebDavResult",
                    JSONObject()
                        .put("ok", true)
                        .put("opType", "download")
                        .put("opId", opId)
                        .put("merged", merged)
                        .put("message", "已安全合并 $merged 张云端卡片")
                        .toString()
                )
            } catch (e: Throwable) {
                activity.dispatchEvent(
                    "onWebDavResult",
                    JSONObject()
                        .put("ok", false)
                        .put("opType", "download")
                        .put("opId", opId)
                        .put("message", e.message ?: "云端合并失败，本地数据未改动")
                        .toString()
                )
            }
        }
        if (!accepted) {
            synchronized(webDavRestoreLock) {
                if (settledDownloadOpId == opId) settledDownloadOpId = 0L
            }
            archive.discard(VaultArchive.SOURCE_WEBDAV, opId)
        }
        return accepted
    }

    companion object {
        internal fun resolveClaimableOpId(
            activeOpId: Long,
            settledOpId: Long,
            requestedOpId: Long,
        ): Long {
            val target = if (requestedOpId > 0L) requestedOpId else activeOpId
            if (target <= 0L || target != activeOpId || target == settledOpId) return 0L
            return target
        }

        internal fun buildPreviewEventPayload(previewJson: JSONObject, opId: Long): JSONObject =
            JSONObject(previewJson.toString()).apply {
                put("ok", true)
                put("opType", "download")
                put("opId", opId)
                put("preview", true)
                put("source", "webdav")
            }
    }
}
