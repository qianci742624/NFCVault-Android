/**
 * sync.mjs — 应用锁、后台模拟开关、WebDAV 安全同步（复用预览/去重/确认合并）及后台通知停止同步。
 */

import { bridge, hwState, registerVaultEvents } from "./nfc.mjs";
import { logError } from "./storage.mjs";

/**
 * WebDAV 自动备份防抖调度器：
 * - 调度时与 3 秒定时器触发时双重校验开关、HTTPS 地址与只读保护状态；
 * - 关闭自动备份或进入只读保护时立即 clearTimeout 取消已排队任务。
 */
export function createAutoUploadScheduler({
  isEnabled,
  isValidUrl,
  isReadOnly = () => false,
  onUpload,
  onError = (err) => logError("sync.autoWebDavUpload", err),
  delayMs = 3000,
}) {
  let timer = null;

  function cancel() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function schedule() {
    if (!isEnabled?.() || !isValidUrl?.() || isReadOnly?.()) {
      cancel();
      return false;
    }
    cancel();
    timer = setTimeout(() => {
      timer = null;
      if (!isEnabled?.() || !isValidUrl?.() || isReadOnly?.()) {
        return;
      }
      try {
        onUpload?.();
      } catch (err) {
        onError?.(err);
      }
    }, delayMs);
    return true;
  }

  function isPending() {
    return timer !== null;
  }

  return { schedule, cancel, isPending };
}

export function initSyncAndSecurity(ctx) {
  const {
    el,
    showToast,
    sheet,
    row,
    node,
    action,
    vaultBody,
    closePanel,
    reloadCards,
    renderWallet,
    renderWriteSources,
    syncWalletEmulationBadges,
    renderFocusStage,
    stopAllEmulationAndCloseFocus,
    getFocusCardId,
    clearInlineEmulation,
    onExternalHceStopped,
    stopLabTools,
    isReadOnly = () => false,
  } = ctx;

  // 1. 应用锁开关（启用失败时自动回退开关并提示）
  const appLockEl = el("setting-applock");
  if (appLockEl) {
    try {
      appLockEl.checked = Boolean(bridge?.isAppLockEnabled?.());
    } catch (err) {
      logError("sync.loadAppLock", err);
    }
    const defaultAppLockNote = appLockEl.closest("label")?.querySelector(".micro-note")?.textContent || "";
    const readActualAppLock = (fallback) => {
      try {
        if (typeof bridge?.isAppLockEnabled === "function") return Boolean(bridge.isAppLockEnabled());
      } catch (err) {
        logError("sync.readAppLock", err);
      }
      return fallback;
    };
    appLockEl.addEventListener("change", () => {
      const want = appLockEl.checked;
      const noteEl = appLockEl.closest("label")?.querySelector(".micro-note");
      try {
        const ok = bridge?.setAppLockEnabled?.(want);
        if (ok === false) {
          const actual = readActualAppLock(!want);
          appLockEl.checked = actual;
          const msg = want
            ? "系统未设置锁屏密码或生物识别，无法开启应用锁"
            : "未能关闭应用锁，已保留原状态";
          if (noteEl) {
            noteEl.textContent = msg;
            noteEl.classList.add("danger-text");
          }
          showToast(msg, true);
          return;
        }
        appLockEl.checked = readActualAppLock(want);
        if (noteEl && defaultAppLockNote) {
          noteEl.textContent = defaultAppLockNote;
          noteEl.classList.remove("danger-text");
        }
        showToast(appLockEl.checked ? "已开启应用锁（退后台 1 分钟自动锁）" : "已关闭应用锁");
      } catch (err) {
        logError("sync.setAppLock", err);
        appLockEl.checked = readActualAppLock(!want);
        if (noteEl) {
          noteEl.textContent = "更新应用锁设置失败，已保留原状态";
          noteEl.classList.add("danger-text");
        }
        showToast("更新应用锁设置失败", true);
      }
    });
  }

  // 2. 允许后台运行开关
  const bgEl = el("setting-bg-emulate");
  if (bgEl) {
    try {
      bgEl.checked = Boolean(bridge?.getBackgroundEmulation?.());
    } catch (err) {
      logError("sync.loadBgEmul", err);
    }
    bgEl.addEventListener("change", () => {
      try {
        bridge?.setBackgroundEmulation?.(bgEl.checked);
        showToast(bgEl.checked ? "已开启允许后台运行" : "已关闭后台运行");
      } catch (err) {
        logError("sync.setBgEmul", err);
        showToast("更新后台运行设置失败", true);
      }
    });
  }

  // 2.5 锁屏时停止模拟开关（默认关闭，开启后锁屏或应用锁定自动停止 HCE）
  const stopLockEl = el("setting-stop-hce-on-lock");
  if (stopLockEl) {
    try {
      stopLockEl.checked = Boolean(bridge?.getStopHceOnLock?.());
    } catch (err) {
      logError("sync.loadStopHceOnLock", err);
    }
    stopLockEl.addEventListener("change", () => {
      const want = stopLockEl.checked;
      try {
        bridge?.setStopHceOnLock?.(want);
        showToast(want ? "已开启锁屏自动停止 HCE" : "已关闭锁屏自动停止 HCE");
      } catch (err) {
        logError("sync.setStopHceOnLock", err);
        stopLockEl.checked = !want;
        showToast("更新锁屏停止设置失败", true);
      }
    });
  }

  // 3. WebDAV 加密云同步（禁止直接覆盖本地卡库，复用预览/去重/确认合并）
  const wUrl = el("webdav-url");
  const wUser = el("webdav-user");
  const wPass = el("webdav-pass");
  const wKey = el("webdav-key");
  const wAuto = el("webdav-auto");
  const wStat = el("webdav-status");

  let webdavSilentUpload = false;
  let webdavRestoring = false;
  let restoreDecisionSent = false;
  let activeRestoreOpId = 0;
  const settledRestoreOpIds = new Set();
  let activeUploadId = 0;
  let uploadAgain = false;
  let latestDownloadOpId = 0;
  const persistedWebDav = { url: "", autoSync: false };

  // The dialog is shared with local restore, card details and QR sharing.
  let restoreRow = null;
  function closeOwnPreview() {
    const ownsPanel = restoreRow && vaultBody.contains(restoreRow);
    restoreRow = null;
    if (ownsPanel) closePanel();
  }

  function setWebDavDownloadBusy(busy) {
    webdavRestoring = Boolean(busy);
    refreshTransferUi();
  }

  function refreshTransferUi() {
    const busy = webdavRestoring || activeUploadId > 0;
    for (const control of [el("webdav-download"), el("webdav-upload"), wAuto, wUrl, wUser, wPass, wKey]) {
      if (control) control.disabled = busy;
    }
  }

  function startUpload(silent) {
    if (webdavRestoring || activeUploadId) return;
    const id = Number(bridge?.syncWebDavUploadAsync?.());
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("WebDAV upload not queued");
    activeUploadId = id;
    webdavSilentUpload = silent;
    refreshTransferUi();
  }

  function rememberSettledOp(opId) {
    if (opId <= 0) return;
    settledRestoreOpIds.add(opId);
    if (settledRestoreOpIds.size > 64) {
      const oldest = settledRestoreOpIds.values().next().value;
      settledRestoreOpIds.delete(oldest);
    }
  }

  const autoUploadScheduler = createAutoUploadScheduler({
    isEnabled: () => Boolean(persistedWebDav.autoSync),
    isValidUrl: () => Boolean(persistedWebDav.url.startsWith("https://")),
    isReadOnly: () => Boolean(isReadOnly?.()) || webdavRestoring,
    onUpload: () => startUpload(true),
    onError: (err) => {
      webdavSilentUpload = false;
      logError("sync.autoWebDavUpload", err);
    },
    delayMs: 3000,
  });

  let webdavCredentialError = "";

  function updateWebDavFoldHint() {
    const hint = el("webdav-fold-hint");
    if (!hint) return;
    if (webdavCredentialError) {
      hint.textContent = "凭据需重填";
      hint.classList.add("is-warn");
      return;
    }
    const hasUrl = Boolean(wUrl?.value?.trim()?.startsWith("https://"));
    if (!hasUrl) {
      hint.textContent = "未配置";
      hint.classList.remove("is-warn");
    } else if (wAuto?.checked) {
      hint.textContent = "自动同步开";
      hint.classList.remove("is-warn");
    } else {
      hint.textContent = "已配置";
      hint.classList.remove("is-warn");
    }
  }

  function scheduleAutoWebDavUpload() {
    if (activeUploadId) {
      uploadAgain = Boolean(persistedWebDav.autoSync);
      return uploadAgain;
    }
    return autoUploadScheduler.schedule();
  }

  function cancelAutoWebDavUpload() {
    uploadAgain = false;
    autoUploadScheduler.cancel();
  }

  if (wUrl) {
    try {
      const cfg = JSON.parse(bridge?.getWebDavConfig?.() || "{}");
      if (cfg.url) wUrl.value = cfg.url;
      if (cfg.username) wUser.value = cfg.username;
      if (cfg.hasPassword) wPass.placeholder = "已保存（留空则保持不变）";
      if (cfg.hasPassphrase) wKey.placeholder = "已保存（留空则保持不变）";
      if (wAuto) wAuto.checked = Boolean(cfg.autoSync);
      persistedWebDav.url = String(cfg.url || "").trim();
      persistedWebDav.autoSync = Boolean(cfg.autoSync);
      webdavCredentialError = String(cfg.credentialError || "").trim();
      if (webdavCredentialError && wStat) {
        wStat.textContent = webdavCredentialError;
      } else if (cfg.legacyCleanupPending && wStat) {
        wStat.textContent = "旧版明文凭据尚未完全清理，请点击保存以完成迁移";
      }
      updateWebDavFoldHint();
    } catch (err) {
      logError("sync.loadWebDavConfig", err);
    }

    const saveCfg = () => {
      const nextUrl = wUrl.value.trim();
      const nextAuto = Boolean(wAuto?.checked);
      try {
        const ok = bridge?.saveWebDavConfig?.(
          nextUrl,
          wUser.value.trim(),
          wPass.value,
          wKey.value,
          nextAuto
        );
        if (ok === false) {
          if (wAuto) wAuto.checked = Boolean(persistedWebDav.autoSync);
          if (!persistedWebDav.autoSync) cancelAutoWebDavUpload();
          if (wStat) wStat.textContent = "保存 WebDAV 配置失败，已恢复原设置";
          updateWebDavFoldHint();
          showToast("保存 WebDAV 加密凭据失败", true);
          return false;
        }
        persistedWebDav.url = nextUrl;
        persistedWebDav.autoSync = nextAuto;
        webdavCredentialError = "";
        if (!persistedWebDav.autoSync) cancelAutoWebDavUpload();
        updateWebDavFoldHint();
        return true;
      } catch (err) {
        logError("sync.saveWebDavConfig", err);
        if (wAuto) wAuto.checked = Boolean(persistedWebDav.autoSync);
        if (!persistedWebDav.autoSync) cancelAutoWebDavUpload();
        if (wStat) wStat.textContent = "保存 WebDAV 配置异常，已恢复原设置";
        updateWebDavFoldHint();
        showToast("保存 WebDAV 配置异常", true);
        return false;
      }
    };

    wAuto?.addEventListener("change", () => {
      if (!saveCfg()) return;
      showToast(persistedWebDav.autoSync ? "已开启修改后自动加密上传" : "已关闭自动上传");
    });

    for (const inputEl of [wUrl, wUser, wPass, wKey]) {
      inputEl?.addEventListener("input", () => {
        cancelAutoWebDavUpload();
      });
    }

    el("webdav-upload")?.addEventListener("click", () => {
      if (webdavRestoring || activeUploadId) return;
      if (isReadOnly?.()) {
        if (wStat) wStat.textContent = "本地卡库读取异常，已进入只读保护并禁止上传";
        showToast("卡库读取异常，已阻止上传以防覆盖云端备份", true);
        return;
      }
      if (!wUrl.value.trim().startsWith("https://")) {
        if (wStat) wStat.textContent = "请填写 https:// 开头的 WebDAV 地址";
        showToast("请填写 HTTPS WebDAV 地址", true);
        return;
      }
      if (!saveCfg()) return;
      if (wStat) wStat.textContent = "正在本地加密并上传…";
      try {
        cancelAutoWebDavUpload();
        startUpload(false);
      } catch (err) {
        if (wStat) wStat.textContent = "上传未启动，请重试";
        logError("sync.webdavUpload", err);
        showToast("无法启动 WebDAV 上传", true);
      }
    });

    el("webdav-download")?.addEventListener("click", () => {
      if (webdavRestoring || activeUploadId) return;
      cancelAutoWebDavUpload();
      if (!wUrl.value.trim().startsWith("https://")) {
        if (wStat) wStat.textContent = "请先填写 WebDAV 地址与口令";
        showToast("请先填写 WebDAV 地址与口令", true);
        return;
      }
      setWebDavDownloadBusy(true);
      activeRestoreOpId = 0;
      restoreDecisionSent = false;
      if (!saveCfg()) {
        setWebDavDownloadBusy(false);
        return;
      }
      if (wStat) wStat.textContent = "正在从 WebDAV 拉取并解密预览…";
      try {
        if (!bridge?.syncWebDavDownloadAsync?.()) throw new Error("WebDAV download not queued");
      } catch (err) {
        setWebDavDownloadBusy(false);
        if (wStat) wStat.textContent = "下载未启动，请重试";
        logError("sync.webdavDownload", err);
        showToast("无法启动 WebDAV 拉取", true);
      }
    });
  }

  registerVaultEvents({
    onWebDavResult(res) {
      const resOpId = Number(res?.opId || 0);
      const isDownloadOp = res?.opType === "download" || (res?.opType !== "upload" && (Boolean(res?.preview) || res?.merged !== undefined || Boolean(res?.cancelled)));
      if (!isDownloadOp) {
        if (!activeUploadId || resOpId !== activeUploadId) return;
        activeUploadId = 0;
        refreshTransferUi();
        if (uploadAgain) {
          uploadAgain = false;
          scheduleAutoWebDavUpload();
        }
      } else {
        if (!webdavRestoring || resOpId < latestDownloadOpId) return;
        if (resOpId > 0) latestDownloadOpId = resOpId;
      }
      const ok = Boolean(res?.ok);

      // 预览态：复用 VaultArchive 风格确认合并弹窗，绝不直接覆盖本地卡库
      if (ok && res?.preview) {
        // Reject duplicate preview deliveries for an already-settled or already-confirmed opId
        if (resOpId > 0 && (settledRestoreOpIds.has(resOpId) || (activeRestoreOpId === resOpId && restoreDecisionSent))) {
          return;
        }
        if (resOpId > 0 && activeRestoreOpId === resOpId) return;
        setWebDavDownloadBusy(true);
        activeRestoreOpId = resOpId;
        cancelAutoWebDavUpload();
        restoreDecisionSent = false;
        const boundOpId = resOpId;
        const finishRestoreOnce = (commit) => {
          if (restoreDecisionSent || (boundOpId > 0 && settledRestoreOpIds.has(boundOpId))) return false;
          restoreDecisionSent = true;
          rememberSettledOp(boundOpId);
          if (!commit) {
            restoreRow = null;
            if (wStat) wStat.textContent = "已取消云端恢复";
            if (activeRestoreOpId === boundOpId) activeRestoreOpId = 0;
            setWebDavDownloadBusy(false);
          }
          try {
            const accepted = bridge?.finishWebDavRestore?.(Boolean(commit), boundOpId);
            if (commit && accepted === false) {
              // Native no longer owns this preview. Retire it before closePanel calls onDismiss.
              activeRestoreOpId = 0;
              setWebDavDownloadBusy(false);
              closeOwnPreview();
              if (wStat) wStat.textContent = "合并请求未被受理，请重新拉取预览";
              showToast("合并请求未被受理，请重试", true);
              return false;
            }
          } catch (err) {
            if (commit) {
              restoreDecisionSent = false;
              settledRestoreOpIds.delete(boundOpId);
              showToast("合并请求失败", true);
            }
            logError(commit ? "sync.webdavCommit" : "sync.webdavCancel", err);
            return false;
          }
          return true;
        };

        if (el("vault-panel")?.open) {
          finishRestoreOnce(false);
          if (wStat) wStat.textContent = "其他操作进行中，已取消云端预览，请稍后重试";
          return;
        }
        const addCount = Number(res.add || 0);
        const skipCount = Number(res.skip || 0);
        const names = Array.isArray(res.names) ? res.names : [];
        if (wStat) wStat.textContent = `云端预览：将新增 ${addCount} 张，跳过 ${skipCount} 张重复卡片`;

        sheet("云端恢复预览", () => {
          finishRestoreOnce(false);
        });
        restoreRow = row("将新增", `${addCount} 张`);
        vaultBody.append(
          restoreRow,
          row("已存在，跳过", `${skipCount} 张`),
          node("p", "按原顺序安全合并，绝不覆盖现有本地卡片；若预览期间本地卡包发生变动将自动中止。", "micro-note")
        );
        const dismissBtn = action(addCount > 0 ? "取消" : "完成", () => {
          if (!restoreDecisionSent) finishRestoreOnce(false);
          closePanel();
        });
        if (addCount > 0) {
          const confirmBtn = action(
            "确认合并",
            () => {
              if (restoreDecisionSent) return;
              confirmBtn.disabled = true;
              if (wStat) wStat.textContent = "正在校验并合并云端卡片…";
              if (!finishRestoreOnce(true)) {
                if (!restoreDecisionSent) confirmBtn.disabled = false;
              } else {
                confirmBtn.textContent = "合并中…";
                dismissBtn.textContent = "关闭";
              }
            },
            "btn-primary"
          );
          vaultBody.append(
            node("p", names.join("、") + (addCount > 4 ? "…" : ""), "micro-note"),
            confirmBtn
          );
        }
        vaultBody.append(dismissBtn);
        return;
      }

      // 合并完成 / 取消 / 上传完成 / 错误
      if (isDownloadOp && resOpId > 0 && !activeRestoreOpId && settledRestoreOpIds.has(resOpId)) return;
      const isMatchingDownload = !resOpId || !activeRestoreOpId || resOpId === activeRestoreOpId;
      if (isDownloadOp && !isMatchingDownload) return;
      const msg = res?.message || (ok ? "WebDAV 同步完成" : "WebDAV 同步失败");
      if (wStat) wStat.textContent = msg;
      if (res?.cancelled) {
        rememberSettledOp(resOpId);
        restoreDecisionSent = true;
        activeRestoreOpId = 0;
        setWebDavDownloadBusy(false);
        closeOwnPreview();
        return;
      }
      if (ok && res?.merged !== undefined) {
        rememberSettledOp(resOpId);
        restoreDecisionSent = true;
        activeRestoreOpId = 0;
        setWebDavDownloadBusy(false);
        closeOwnPreview();
        reloadCards();
        renderWallet();
        renderWriteSources();
      } else if (!ok && isDownloadOp) {
        rememberSettledOp(resOpId);
        const wasRestoring = webdavRestoring;
        activeRestoreOpId = 0;
        setWebDavDownloadBusy(false);
        if (wasRestoring) {
          restoreDecisionSent = true;
          closeOwnPreview();
        }
      }
      const wasSilent = webdavSilentUpload;
      webdavSilentUpload = false;
      if (!wasSilent || !ok) showToast(msg, !ok);
    },

    // 后台通知栏停止或退后台自动停止：同步更新目标态、卡包、模拟页面和快捷按钮
    onBackgroundStopped(info) {
      const includeRoot = Boolean(info?.includeRoot);
      hwState.activeHceId = "";
      hwState.lastApduStatus = "";
      if (includeRoot) {
        hwState.activeRootCardId = "";
        hwState.activeRootUid = "";
      }
      onExternalHceStopped?.(includeRoot);
      clearInlineEmulation?.(includeRoot);
      if (getFocusCardId()) {
        stopAllEmulationAndCloseFocus();
      } else {
        renderFocusStage();
      }
      stopLabTools?.(true);
      syncWalletEmulationBadges();
      renderWriteSources();
    },
  });

  return {
    scheduleAutoWebDavUpload,
    cancelAutoWebDavUpload,
    updateWebDavFoldHint,
  };
}
