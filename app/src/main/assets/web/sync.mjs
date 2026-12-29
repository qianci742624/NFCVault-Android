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
    appLockEl.addEventListener("change", () => {
      const want = appLockEl.checked;
      try {
        const ok = bridge?.setAppLockEnabled?.(want);
        if (want && ok === false) {
          appLockEl.checked = false;
          const noteEl = appLockEl.closest("label")?.querySelector(".micro-note");
          if (noteEl) {
            noteEl.textContent = "系统未设置锁屏密码或生物识别，无法开启应用锁";
            noteEl.classList.add("danger-text");
          }
          showToast("系统未设置锁屏密码或生物识别，无法开启应用锁", true);
          return;
        }
        showToast(want ? "已开启应用锁（退后台 1 分钟自动锁）" : "已关闭应用锁");
      } catch (err) {
        logError("sync.setAppLock", err);
        appLockEl.checked = !want;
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
  let latestUploadOpId = 0;
  let latestDownloadOpId = 0;

  const autoUploadScheduler = createAutoUploadScheduler({
    isEnabled: () => Boolean(wAuto?.checked),
    isValidUrl: () => Boolean(wUrl?.value?.trim()?.startsWith("https://")),
    isReadOnly: () => Boolean(isReadOnly?.()) || webdavRestoring,
    onUpload: () => {
      webdavSilentUpload = true;
      bridge?.syncWebDavUploadAsync?.();
    },
    onError: (err) => {
      webdavSilentUpload = false;
      logError("sync.autoWebDavUpload", err);
    },
    delayMs: 3000,
  });

  function updateWebDavFoldHint() {
    const hint = el("webdav-fold-hint");
    if (!hint) return;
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
    return autoUploadScheduler.schedule();
  }

  function cancelAutoWebDavUpload() {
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
      updateWebDavFoldHint();
    } catch (err) {
      logError("sync.loadWebDavConfig", err);
    }

    const saveCfg = () => {
      try {
        const ok = bridge?.saveWebDavConfig?.(
          wUrl.value.trim(),
          wUser.value.trim(),
          wPass.value,
          wKey.value,
          Boolean(wAuto?.checked)
        );
        if (ok === false) {
          showToast("保存 WebDAV 加密凭据失败", true);
          return false;
        }
        updateWebDavFoldHint();
        return true;
      } catch (err) {
        logError("sync.saveWebDavConfig", err);
        showToast("保存 WebDAV 配置异常", true);
        return false;
      }
    };

    wAuto?.addEventListener("change", () => {
      if (!wAuto.checked) {
        cancelAutoWebDavUpload();
      }
      if (!saveCfg()) return;
      showToast(wAuto.checked ? "已开启修改后自动加密上传" : "已关闭自动上传");
    });

    for (const inputEl of [wUrl, wUser, wPass, wKey]) {
      inputEl?.addEventListener("input", () => {
        cancelAutoWebDavUpload();
      });
    }

    el("webdav-upload")?.addEventListener("click", () => {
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
        bridge?.syncWebDavUploadAsync?.();
      } catch (err) {
        logError("sync.webdavUpload", err);
        showToast("无法启动 WebDAV 上传", true);
      }
    });

    el("webdav-download")?.addEventListener("click", () => {
      cancelAutoWebDavUpload();
      if (!wUrl.value.trim().startsWith("https://")) {
        if (wStat) wStat.textContent = "请先填写 WebDAV 地址与口令";
        showToast("请先填写 WebDAV 地址与口令", true);
        return;
      }
      webdavRestoring = true;
      if (!saveCfg()) {
        webdavRestoring = false;
        return;
      }
      if (wStat) wStat.textContent = "正在从 WebDAV 拉取并解密预览…";
      try {
        bridge?.syncWebDavDownloadAsync?.();
      } catch (err) {
        webdavRestoring = false;
        logError("sync.webdavDownload", err);
        showToast("无法启动 WebDAV 拉取", true);
      }
    });
  }

  registerVaultEvents({
    onWebDavResult(res) {
      const resOpId = Number(res?.opId || 0);
      const isDownloadOp = res?.opType === "download" || Boolean(res?.preview) || res?.merged !== undefined || Boolean(res?.cancelled);
      if (resOpId > 0) {
        if (isDownloadOp) {
          if (resOpId < latestDownloadOpId) return;
          latestDownloadOpId = resOpId;
        } else {
          if (resOpId < latestUploadOpId) return;
          latestUploadOpId = resOpId;
        }
      }
      const ok = Boolean(res?.ok);

      // 预览态：复用 VaultArchive 风格确认合并弹窗，绝不直接覆盖本地卡库
      if (ok && res?.preview) {
        webdavRestoring = true;
        cancelAutoWebDavUpload();
        restoreDecisionSent = false;
        const finishRestoreOnce = (commit) => {
          if (restoreDecisionSent) return false;
          restoreDecisionSent = true;
          if (!commit) webdavRestoring = false;
          try {
            bridge?.finishWebDavRestore?.(Boolean(commit));
          } catch (err) {
            if (commit) {
              restoreDecisionSent = false;
              showToast("合并请求失败", true);
            }
            logError(commit ? "sync.webdavCommit" : "sync.webdavCancel", err);
            return false;
          }
          return true;
        };

        const addCount = Number(res.add || 0);
        const skipCount = Number(res.skip || 0);
        const names = Array.isArray(res.names) ? res.names : [];
        if (wStat) wStat.textContent = `云端预览：将新增 ${addCount} 张，跳过 ${skipCount} 张重复卡片`;

        sheet("云端恢复预览", () => {
          finishRestoreOnce(false);
        });
        vaultBody.append(
          row("将新增", `${addCount} 张`),
          row("已存在，跳过", `${skipCount} 张`),
          node("p", "按原顺序安全合并，绝不覆盖现有本地卡片；若预览期间本地卡包发生变动将自动中止。", "micro-note")
        );
        if (addCount > 0) {
          const confirmBtn = action(
            "确认合并",
            () => {
              if (restoreDecisionSent) return;
              confirmBtn.disabled = true;
              if (wStat) wStat.textContent = "正在校验并合并云端卡片…";
              if (!finishRestoreOnce(true)) {
                confirmBtn.disabled = false;
              }
            },
            "btn-primary"
          );
          vaultBody.append(
            node("p", names.join("、") + (addCount > 4 ? "…" : ""), "micro-note"),
            confirmBtn
          );
        }
        vaultBody.append(
          action(addCount > 0 ? "取消" : "完成", () => {
            finishRestoreOnce(false);
            closePanel();
          })
        );
        return;
      }

      // 合并完成 / 取消 / 上传完成 / 错误
      const msg = res?.message || (ok ? "WebDAV 同步完成" : "WebDAV 同步失败");
      if (wStat) wStat.textContent = msg;
      if (res?.cancelled) {
        restoreDecisionSent = true;
        webdavRestoring = false;
        closePanel();
        return;
      }
      if (ok && res?.merged !== undefined) {
        restoreDecisionSent = true;
        webdavRestoring = false;
        closePanel();
        reloadCards();
        renderWallet();
        renderWriteSources();
      } else if (!ok && isDownloadOp) {
        const wasRestoring = webdavRestoring;
        webdavRestoring = false;
        if (wasRestoring) {
          restoreDecisionSent = true;
          closePanel();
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
