/**
 * sync.mjs — AppLock, Background Emulation Toggles & Sync/Security Facade.
 * Unidirectional DAG Level 3 (delegates WebDAV UI/scheduler to webdav_sync_ui.mjs).
 */
import { bridge, hwState, registerVaultEvents } from "./nfc.mjs";
import { logError } from "./storage.mjs";
import { initWebDavSyncUi } from "./webdav_sync_ui.mjs";
export { createAutoUploadScheduler } from "./webdav_sync_ui.mjs";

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

  // 3. WebDAV 加密云同步（委托至独立模块 webdav_sync_ui.mjs）
  const webDavApi = initWebDavSyncUi({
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
    isReadOnly,
  });

  registerVaultEvents({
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

  return webDavApi;
}
