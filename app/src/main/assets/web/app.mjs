/**
 * app.mjs — Application Bootstrap, Core Shell, Tab Orchestrator & Controller Wiring.
 * Unidirectional DAG Level 3: assembles all domain controllers via ctx injection with zero circular imports.
 */
import { createMotion } from "./motion.mjs";
import { setupLayouts } from "./layouts.mjs";
import {
  commitCardsTransaction,
  createWriteSessionController,
  isScopedUnavailableInfo,
  logError,
  matchesUnavailableScope,
  parseStoredCardsJson,
  persistCardsRaw,
} from "./storage.mjs";
import { bridge, hwState } from "./nfc.mjs";
import { triggerInlineTapFeedback } from "./wallet.mjs";
import { initSyncAndSecurity } from "./sync.mjs";
import { createLabController } from "./lab.mjs";
import { createProToolsController } from "./pro_tools.mjs";
import {
  createAppState,
  getDefaultCardTheme,
  repairCardPayloadFromNdef,
  resolveShortcutActionOutcome,
} from "./app_state.mjs";
import { createCustomSelectController } from "./custom_select.mjs";
import { createColorPickerController } from "./color_picker.mjs";
import { createShareQrController } from "./share_qr.mjs";
import { createEmulationController } from "./emulation_controller.mjs";
import { createWalletController } from "./wallet_controller.mjs";
import { createWriteController } from "./write_controller.mjs";
import { createReadController } from "./read_controller.mjs";
import { createCardEditorController } from "./card_editor_controller.mjs";
import { createSettingsController } from "./settings_controller.mjs";

const rootEl = document.documentElement;
const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");
const landscapeMedia = window.matchMedia("(min-width: 720px), (orientation: landscape) and (min-width: 560px)");
const el = (id) => document.getElementById(id);

const appState = createAppState();
const writeSessionCtrl = createWriteSessionController();
const task = el("confirm-task");
const panel = el("vault-panel");

const NOOP_MOTION = Object.freeze({
  begin: () => () => {},
  move() {},
  focus() {},
  reset() {},
  clearFlight() {},
});

const NOOP_LAYOUTS = Object.freeze({
  finish() {},
  take() { return null; },
  getMode() { return "stack"; },
});

// Single controller registry (zero scattered top-level mutable lets / zero TDZ)
const ctrls = {
  motion: NOOP_MOTION,
  customSelect: null,
  settings: null,
  emulation: null,
  wallet: null,
  write: null,
  read: null,
  shareQr: null,
  cardEditor: null,
  lab: null,
  proTools: null,
  sync: null,
};

const bootErrors = [];
function runBootStep(stepName, fn) {
  try {
    return fn();
  } catch (err) {
    logError(`boot.${stepName}`, err);
    const msg = err?.message || String(err || "未知初始化异常");
    bootErrors.push(`${stepName}: ${msg}`);
    return null;
  }
}

function surfaceBootErrorsIfAny() {
  if (!bootErrors.length) return;
  const tip = el("wallet-tip");
  if (tip) {
    tip.hidden = false;
    tip.textContent = `初始化部分异常（已安全降级）：${bootErrors[0]}`;
  }
}

function showToast(msg, error = false) {
  const text = String(msg || "").trim();
  if (!text || !error) return;
  console.warn("[NFCVault:notice]", text);
  try { bridge?.showToast?.(text, true); } catch (err) { logError("app.toast", err); }
}

function emitHaptic(heavy = false) {
  if (!appState.userSettings.haptic) return;
  try { bridge?.triggerHaptic?.(Boolean(heavy)); } catch (err) { logError("app", err); }
}

window.__vaultApplyInsets = (top, right, bottom, left) => {
  rootEl.style.setProperty("--safe-top", top + "px");
  rootEl.style.setProperty("--safe-right", right + "px");
  rootEl.style.setProperty("--safe-bottom", bottom + "px");
  rootEl.style.setProperty("--safe-left", left + "px");
};

// ---------------------------------------------------------------------------
// 1. Core Dialogs, Persistence & Native Back Stack
// ---------------------------------------------------------------------------
function confirmTask(title, copy, ok, action, danger = false) {
  if (task.open) return;
  appState.pendingTask = action;
  el("task-title").textContent = title;
  el("task-copy").textContent = copy;
  const okBtn = el("task-ok");
  okBtn.textContent = ok;
  okBtn.classList.toggle("btn-danger", Boolean(danger));
  okBtn.classList.toggle("btn-soft", !danger);
  task.showModal();
  syncBackInterceptor();
}
function dismissTask() {
  appState.pendingTask = null;
  const okBtn = el("task-ok");
  okBtn.classList.remove("btn-danger");
  okBtn.classList.add("btn-soft");
  if (task.open) task.close();
  syncBackInterceptor();
}
const boundBackdropDialogs = new WeakSet();
function bindDialogBackdropClose(dialogEl, onClose, canClose = () => true) {
  if (!dialogEl || boundBackdropDialogs.has(dialogEl)) return;
  boundBackdropDialogs.add(dialogEl);
  let downOutside = false;
  const isOutside = (e) => {
    const r = dialogEl.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  dialogEl.addEventListener("pointerdown", (e) => {
    downOutside = e.target === dialogEl && isOutside(e);
  });
  dialogEl.addEventListener("click", (e) => {
    const shouldClose = downOutside && e.target === dialogEl && isOutside(e) && Boolean(canClose());
    downOutside = false;
    if (shouldClose) onClose();
  });
}

el("task-cancel").onclick = dismissTask;
task.oncancel = dismissTask;
bindDialogBackdropClose(task, dismissTask);
el("task-ok").onclick = () => {
  const run = appState.pendingTask;
  dismissTask();
  run?.();
};

function stopWriteAndScanBeforeTools() {
  if (hwState.writeMode || writeSessionCtrl.isLocked()) {
    writeSessionCtrl.stop();
    try { bridge?.stopWriteMode?.(); } catch (err) { logError("app.stopWrite", err); }
    hwState.writeMode = false;
    ctrls.write?.updateWriteUi?.();
  }
  interruptedRead = false;
  if (ctrls.read?.getActiveReadScanSessionId?.() || hwState.scanMode) {
    ctrls.read?.clearActiveReadScanSessionId?.();
    try { bridge?.setScanMode?.(false); } catch (err) { logError("app.stopScan", err); }
    hwState.scanMode = false;
    ctrls.read?.updateScanUi?.();
  }
}

// Block accidental text selection outside inputs
document.addEventListener("selectstart", (e) => {
  const tag = e.target?.tagName;
  if (tag !== "INPUT" && tag !== "TEXTAREA") e.preventDefault();
});
document.addEventListener("contextmenu", (e) => {
  const tag = e.target?.tagName;
  if (tag !== "INPUT" && tag !== "TEXTAREA") e.preventDefault();
});

// ---------------------------------------------------------------------------
// 1. Native Android Back Stack Sync
// ---------------------------------------------------------------------------
function syncPageScrollLock() {
  // Keep sticky mastheads pinned in place while scrolled: lock strictly via touchmove/wheel guards +
  // backdrop touch-action:none (never toggle body position:fixed or html+body overflow:hidden, both of which
  // detach position:sticky mastheads from the viewport and expose scrolled cards at the top).
  const hasOverlay = Boolean(
    appState.colorPickerOpen ||
    appState.selectSheetOpen ||
    appState.disclaimerOpen ||
    appState.cardMenuOpen ||
    appState.bgEditorOpen ||
    ctrls.proTools?.isToolSheetOpen?.() ||
    panel.open ||
    task.open ||
    appState.editSheetOpen ||
    (landscapeMedia.matches && appState.settingsSheetOpen)
  );
  if (hasOverlay === appState.isPageScrollLocked) return;
  appState.isPageScrollLocked = hasOverlay;
  document.documentElement.classList.toggle("is-scroll-locked", hasOverlay);
  document.body.classList.toggle("is-scroll-locked", hasOverlay);
}

function canTargetScrollInsideOverlay(target) {
  let node = target;
  while (node && node !== document.body && node !== document.documentElement) {
    if (node instanceof Element) {
      const canScrollY = node.scrollHeight > node.clientHeight + 1;
      const canScrollX = node.scrollWidth > node.clientWidth + 1;
      if (canScrollY || canScrollX) {
        const style = window.getComputedStyle(node);
        const oy = style.overflowY;
        const ox = style.overflowX;
        if (canScrollY && (oy === "auto" || oy === "scroll")) return true;
        if (canScrollX && (ox === "auto" || ox === "scroll")) return true;
      }
    }
    node = node.parentNode;
  }
  return false;
}

document.addEventListener("touchmove", (e) => {
  if (appState.focusCardId) {
    e.preventDefault();
    return;
  }
  if (!appState.isPageScrollLocked) return;
  if (canTargetScrollInsideOverlay(e.target)) return;
  e.preventDefault();
}, { passive: false });

document.addEventListener("wheel", (e) => {
  if (!appState.isPageScrollLocked) return;
  if (canTargetScrollInsideOverlay(e.target)) return;
  e.preventDefault();
}, { passive: false });

/**
 * Unified smooth accordion animation for all <details class="adv-fold|guide-disclosure"> elements.
 * Matches the app's 260ms cubic-bezier(0.22, 1, 0.36, 1) fold feel, supports mid-flight reversal,
 * cleans up on programmatic .open resets, and respects [data-motion="off"].
 */
function initSmoothDetailsAccordions() {
  const ease = "cubic-bezier(0.22, 1, 0.36, 1)";
  const animStateMap = new WeakMap();

  const stopAnim = (details, body) => {
    const st = animStateMap.get(details);
    if (!st) return;
    st.token += 1;
    if (st.boxAnim) { try { st.boxAnim.cancel(); } catch { /* already finished */ } st.boxAnim = null; }
    if (st.bodyAnim) { try { st.bodyAnim.cancel(); } catch { /* already finished */ } st.bodyAnim = null; }
    st.closing = false;
    details.style.height = "";
    details.style.overflow = "";
    if (body) {
      body.style.opacity = "";
      body.style.transform = "";
    }
  };

  for (const details of document.querySelectorAll("details.adv-fold, details.guide-disclosure")) {
    const summary = details.querySelector(":scope > summary");
    if (!summary) continue;
    animStateMap.set(details, { boxAnim: null, bodyAnim: null, closing: false, token: 0 });

    details.addEventListener("toggle", () => {
      if (!details.open) {
        details.classList.remove("is-closing");
        stopAnim(details, summary.nextElementSibling);
      }
    });

    summary.addEventListener("click", (e) => {
      const body = summary.nextElementSibling;
      if (!body || typeof details.animate !== "function" || rootEl.dataset.motion === "off") return;
      e.preventDefault();
      emitHaptic(false);

      const st = animStateMap.get(details);
      const shouldOpen = !details.open || st.closing;
      const startHeight = details.getBoundingClientRect().height;
      const startBodyOp = details.open ? (parseFloat(getComputedStyle(body).opacity) || 1) : 0;

      stopAnim(details, body);
      const token = ++st.token;

      if (shouldOpen) {
        details.classList.remove("is-closing");
        details.open = true;
        const endHeight = details.getBoundingClientRect().height;
        if (Math.abs(endHeight - startHeight) < 1) return;
        details.style.overflow = "hidden";
        const boxAnim = details.animate(
          [{ height: `${startHeight}px` }, { height: `${endHeight}px` }],
          { duration: 260, easing: ease }
        );
        const bodyAnim = body.animate(
          [
            { opacity: startBodyOp, transform: "translate3d(0, -6px, 0)" },
            { opacity: 1, transform: "translate3d(0, 0, 0)" },
          ],
          { duration: 220, easing: ease }
        );
        st.boxAnim = boxAnim;
        st.bodyAnim = bodyAnim;
        st.closing = false;
        boxAnim.onfinish = () => {
          if (st.token !== token) return;
          st.boxAnim = null;
          st.bodyAnim = null;
          details.style.height = "";
          details.style.overflow = "";
        };
      } else {
        const cs = getComputedStyle(details);
        const padBorder =
          (parseFloat(cs.paddingTop) || 0) +
          (parseFloat(cs.paddingBottom) || 0) +
          (parseFloat(cs.borderTopWidth) || 0) +
          (parseFloat(cs.borderBottomWidth) || 0);
        const endHeight = summary.getBoundingClientRect().height + padBorder;
        if (Math.abs(startHeight - endHeight) < 1) {
          details.open = false;
          return;
        }
        details.classList.add("is-closing");
        details.style.overflow = "hidden";
        const boxAnim = details.animate(
          [{ height: `${startHeight}px` }, { height: `${endHeight}px` }],
          { duration: 240, easing: ease }
        );
        const bodyAnim = body.animate(
          [
            { opacity: startBodyOp, transform: "translate3d(0, 0, 0)" },
            { opacity: 0, transform: "translate3d(0, -6px, 0)" },
          ],
          { duration: 180, easing: "ease-out" }
        );
        st.boxAnim = boxAnim;
        st.bodyAnim = bodyAnim;
        st.closing = true;
        boxAnim.onfinish = () => {
          if (st.token !== token) return;
          st.boxAnim = null;
          st.bodyAnim = null;
          st.closing = false;
          details.open = false;
          details.classList.remove("is-closing");
          details.style.height = "";
          details.style.overflow = "";
        };
      }
    });
  }
}

function syncBackInterceptor() {
  syncPageScrollLock();
  const inSubTab = !landscapeMedia.matches && appState.currentTab !== "cards";
  const shouldIntercept = appState.colorPickerOpen || appState.selectSheetOpen || appState.disclaimerOpen || appState.cardMenuOpen || appState.bgEditorOpen || Boolean(ctrls.proTools?.isToolSheetOpen?.()) || panel.open || task.open || appState.editSheetOpen || appState.settingsSheetOpen || appState.detail !== null || Boolean(appState.focusCardId) || inSubTab;
  try {
    bridge?.setBackInterceptEnabled?.(shouldIntercept);
  } catch (err) { logError("app", err); }
}

function handleNativeBack() {
  if (appState.colorPickerOpen) { ctrls.colorPicker?.close?.(); return; }
  if (appState.selectSheetOpen) { ctrls.customSelect?.closeSelectSheet?.(); return; }
  if (appState.disclaimerOpen) { if (!appState.disclaimerMandatory) ctrls.settings?.closeDisclaimerModal?.(); return; }
  if (task.open) return dismissTask();
  if (appState.cardMenuOpen) return ctrls.cardEditor?.closeCardMenu?.();
  if (appState.bgEditorOpen) return ctrls.cardEditor?.closeBgEditor?.(true);
  if (ctrls.proTools?.isToolSheetOpen?.()) return ctrls.proTools.closeToolSheet();
  if (panel.open) return ctrls.settings?.closePanel?.();
  if (appState.detail !== null && (appState.settingsSheetOpen || appState.currentTab === "settings")) return ctrls.settings?.openDetail?.(null);
  if (appState.editSheetOpen) {
    ctrls.cardEditor?.closeEditSheet?.(false);
    return;
  }
  if (appState.settingsSheetOpen) {
    ctrls.settings?.setSettingsSheetOpen?.(false);
    return;
  }
  if (appState.focusCardId) {
    ctrls.emulation?.stopAllEmulationAndCloseFocus?.();
    return;
  }
  if (!landscapeMedia.matches && appState.currentTab !== "cards") {
    selectTab("cards");
    return;
  }
  syncBackInterceptor();
}

function loadCards() {
  let raw = null;
  try {
    if (typeof bridge?.getCardsJson === "function") {
      raw = bridge.getCardsJson();
    } else if (typeof localStorage !== "undefined") {
      raw = localStorage.getItem("nfcvault-cards");
    }
  } catch (err) {
    logError("loadCards.read", err);
    raw = "__NFCVAULT_READ_ERROR__";
  }

  const hasNativeBridge = typeof bridge?.getCardsJson === "function";
  const parsed = parseStoredCardsJson(raw, { allowMissing: !hasNativeBridge });
  if (!parsed.ok) {
    appState.cardsReadOnly = true;
    appState.cardsCorruptRaw = parsed.rawBackup;
    appState.cardsReadOnlyReason = parsed.error || "卡库 JSON 解析失败";
    appState.cards = [];
    ctrls.sync?.cancelAutoWebDavUpload?.();
    logError("loadCards.corrupt", appState.cardsReadOnlyReason);
    showToast("卡库数据读取异常，已进入只读保护并停止写入", true);
    return;
  }

  appState.cardsReadOnly = false;
  appState.cardsCorruptRaw = "";
  appState.cardsReadOnlyReason = "";
  appState.cards = parsed.cards;
  let repaired = false;
  for (const c of appState.cards) {
    if (repairCardPayloadFromNdef(c)) repaired = true;
  }
  if (repaired && !appState.cardsReadOnly) saveCards();
}

function saveCards() {
  if (appState.cardsReadOnly) return false;
  return persistCardsRaw(appState.cards, bridge);
}

function commitCards(
  mutate,
  {
    candidateImagesToClean = [],
    errorMsg = "保存失败，已回滚修改，请检查存储空间",
    silent = false,
    skipAutoSync = false,
  } = {}
) {
  if (appState.cardsReadOnly) {
    if (!silent) showToast("卡库数据读取异常，已进入只读保护并禁止写入", true);
    return false;
  }
  const res = commitCardsTransaction({
    currentCards: appState.cards,
    mutate,
    persistFn: (next) => persistCardsRaw(next, bridge),
    deleteImageFn: (file) => bridge?.deleteCardImage?.(file),
    candidateImagesToClean,
  });
  appState.cards = res.cards;
  if (!res.ok) {
    if (!silent) showToast(errorMsg, true);
    return false;
  }
  if (!skipAutoSync) {
    ctrls.sync?.scheduleAutoWebDavUpload?.();
  }
  return true;
}

function recordCardUsage(cardId) {
  if (!cardId || appState.cardsReadOnly) return;
  if (!appState.cards.some((c) => c.id === cardId)) return;
  commitCards(
    (draft) => {
      const target = draft.find((c) => c.id === cardId);
      if (target) {
        target.useCount = (Number(target.useCount) || 0) + 1;
        target.lastUsedAt = Date.now();
      }
      return draft;
    },
    { silent: true, skipAutoSync: true }
  );
}

// ---------------------------------------------------------------------------
// 2. Four Tabs & Landscape Split Switch
// ---------------------------------------------------------------------------
const dockButtons = [...document.querySelectorAll(".dock-btn")];
const splitButtons = [...document.querySelectorAll(".seg-btn")];
const tabPanels = [...document.querySelectorAll(".tab-panel"), el("settings-sheet")];
el("settings-sheet").dataset.panel = "settings";
const dock = document.querySelector(".floating-dock");
const names = dockButtons.map(btn => btn.dataset.tab);
document.querySelector(".shell").append(el("settings-sheet"));
// Only direct dock interactions give feedback. Back and NFC intents stay silent.
function chooseDockTab(name) {
  emitHaptic(false);
  if (name !== appState.currentTab) selectTab(name);
}
const walletLayouts = runBootStep("setupLayouts", () => setupLayouts(() => {
  emitHaptic(false);
})) || NOOP_LAYOUTS;
const secondaryPanels = [...document.querySelectorAll(".secondary-grid > .tab-panel")];

function selectSplitTab(name, armHardware = true, forceArmWrite = false) {
  appState.splitTab = name === "write" ? "write" : "read";
  for (const btn of splitButtons) {
    const active = btn.dataset.splitTab === appState.splitTab;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", String(active));
  }
  for (const p of secondaryPanels) {
    p.classList.toggle("is-split-active", p.dataset.panel === appState.splitTab);
  }
  if (appState.splitTab === "write") {
    ctrls.write?.renderWriteSources?.();
    if (armHardware || forceArmWrite) {
      interruptedRead = false;
      ctrls.read?.setAutoScanMode?.(false);
      ctrls.write?.maybeAutoArmWrite?.(forceArmWrite);
    }
  } else {
    const hadWrite = Boolean(hwState.writeMode || writeSessionCtrl.isBusy());
    if (hadWrite) {
      writeSessionCtrl.stop();
      hwState.writeMode = false;
      hwState.writeLabel = "";
    }
    bridge?.stopWriteMode();
    if (hadWrite) ctrls.write?.updateWriteUi?.();
    if (armHardware) {
      ctrls.read?.setAutoScanMode?.(Boolean(appState.userSettings.autoRead && !hwState.activeHceId));
    }
  }
}

let resumeRepaintRaf = 0;
let interruptedRead = false;
let lastHwStatusSeq = 0;
function recoverResumeSurface() {
  if (document.hidden) return;
  // Clear any background-throttled fullscreen closing animation or stuck backdrop
  if (!appState.focusCardId) {
    const stageEl = el("focus-stage");
    if (stageEl) {
      stageEl.classList.remove("is-open", "is-closing");
      stageEl.setAttribute("aria-hidden", "true");
    }
    rootEl.classList.remove("is-focus-open", "simulating");
    ctrls.motion?.clearFlight?.();
  }
  // A focus callback also nudges the compositor. It must not start a new read
  // after an explicit stop or a completed single-shot scan.
  const resumeRead = interruptedRead;
  interruptedRead = false;
  const onReadSurface = landscapeMedia.matches
    ? appState.splitTab === "read"
    : appState.currentTab === "read";
  if (
    resumeRead && onReadSurface &&
    !hwState.proToolMode && !ctrls.proTools?.isToolSheetOpen?.() &&
    appState.userSettings.autoRead &&
    !hwState.activeHceId &&
    !hwState.writeMode &&
    !writeSessionCtrl.isBusy() &&
    !appState.focusCardId
  ) {
    const resumed = ctrls.read?.setAutoScanMode?.(true, { silentOnReject: true });
    // If AppLock or a transient non-foreground state rejected the start while NFC is on,
    // retain interruptedRead so the post-unlock onHostResumed retries once.
    if (resumed === false && hwState.nfcEnabled) {
      interruptedRead = true;
    }
  }
  // Trigger a guaranteed, zero-layout-shift GPU compositor frame commit (fixes Android WebView blank surface on resume)
  const shell = document.querySelector(".shell");
  if (!shell) return;
  if (resumeRepaintRaf) cancelAnimationFrame(resumeRepaintRaf);
  shell.style.opacity = "0.998";
  resumeRepaintRaf = requestAnimationFrame(() => {
    resumeRepaintRaf = requestAnimationFrame(() => {
      resumeRepaintRaf = 0;
      shell.style.opacity = "";
    });
  });
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    const hadScan = Boolean(ctrls.read?.getActiveReadScanSessionId?.());
    if (hadScan) interruptedRead = true;
    ctrls.read?.clearActiveReadScanSessionId?.();
    if (hadScan) {
      hwState.scanMode = false;
      ctrls.read?.updateScanUi?.();
      try {
        bridge?.setScanMode?.(false);
      } catch (err) {
        logError("app.hiddenStopScan", err);
      }
    }
  } else {
    recoverResumeSurface();
  }
});
window.addEventListener("pageshow", () => {
  recoverResumeSurface();
});

function selectTab(name, armHardware = true, forceArmWrite = false) {
  if (!names.includes(name)) return;
  const old = appState.currentTab;
  if (old === "read" && name !== "read" && !landscapeMedia.matches) {
    interruptedRead = false;
    ctrls.read?.clearActiveReadScanSessionId?.();
  }
  if (old === "settings" && appState.detail !== null) ctrls.settings?.openDetail?.(null, { skipReturn: true });
  const finish = ctrls.motion.begin(old, name, tabPanels, landscapeMedia.matches);
  appState.currentTab = name;
  rootEl.dataset.page = name;
  ctrls.motion.move(names.indexOf(name));
  if (!landscapeMedia.matches) {
    el("settings-sheet").setAttribute("aria-hidden", String(name !== "settings"));
  }
  for (const btn of dockButtons) {
    const active = btn.dataset.tab === appState.currentTab;
    btn.classList.toggle("is-active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  }
  for (const p of tabPanels) {
    p.classList.toggle("is-active", p.dataset.panel === appState.currentTab);
  }

  finish();
  if (appState.currentTab === "settings") {
    setTimeout(() => ctrls.settings?.prewarmThemeDetailOnce?.(), 90);
  }
  syncBackInterceptor();
  if (!armHardware) return;
  if (appState.currentTab === "read") {
    selectSplitTab("read", false);
    ctrls.read?.setAutoScanMode?.(Boolean(appState.userSettings.autoRead && !hwState.activeHceId));
  } else if (appState.currentTab === "write") {
    selectSplitTab("write", false);
    ctrls.read?.setAutoScanMode?.(false);
    ctrls.write?.maybeAutoArmWrite?.(forceArmWrite);
  } else {
    // Leave scanning and writing when navigating to cards or settings.
    if (!landscapeMedia.matches) {
      const hadWrite = Boolean(hwState.writeMode || writeSessionCtrl.isBusy());
      if (hadWrite) {
        writeSessionCtrl.stop();
        hwState.writeMode = false;
        hwState.writeLabel = "";
      }
      bridge?.stopWriteMode();
      if (hadWrite) ctrls.write?.updateWriteUi?.();
      ctrls.read?.setAutoScanMode?.(false);
    }
  }
}

for (const btn of dockButtons) {
  btn.addEventListener("click", () => chooseDockTab(btn.dataset.tab));
}
for (const btn of splitButtons) {
  btn.addEventListener("click", () => selectSplitTab(btn.dataset.splitTab, true));
}
function syncLayout() {
  ctrls.motion.reset();
  if (appState.settingsSheetOpen) ctrls.settings?.setSettingsSheetOpen?.(false);
  if (landscapeMedia.matches && appState.currentTab === "settings") selectTab("cards");
  if (!landscapeMedia.matches) {
    el("settings-sheet").setAttribute("aria-hidden", String(appState.currentTab !== "settings"));
    if ((hwState.writeMode || hwState.scanMode) && appState.currentTab !== appState.splitTab) {
      // Rotation only changes presentation. Keep a manually armed reader intact.
      selectTab(appState.splitTab, false);
    }
  }
  syncBackInterceptor();
}
landscapeMedia.addEventListener("change", syncLayout);
el("empty-go-scan").addEventListener("click", () => selectTab("read"));

function stopProTools(silent = false) {
  return ctrls.proTools?.stopProTools?.(silent);
}

function stopLabTools(silent = false) {
  return ctrls.lab?.stopLabTools?.(silent);
}

function handleLabTagWritten(res) {
  return ctrls.lab?.handleLabTagWritten?.(res) || false;
}

// ---------------------------------------------------------------------------
// 3. Domain Controller Assembly (Fail-Safe Unidirectional ctx Injection)
//    Note: ctrls.settings (setupAppearance) MUST run before createMotion so
//    dynamic #motion-mode exists in #appearance-groups.
// ---------------------------------------------------------------------------
try {
ctrls.customSelect = runBootStep("createCustomSelect", () => createCustomSelectController({
  el,
  appState,
  emitHaptic,
  syncBackInterceptor,
}));

ctrls.colorPicker = runBootStep("createColorPicker", () => createColorPickerController({
  el,
  appState,
  syncBackInterceptor,
  emitHaptic,
}));

ctrls.settings = runBootStep("createSettings", () => createSettingsController({
  el,
  rootEl,
  appState,
  darkMedia,
  landscapeMedia,
  task,
  panel,
  showToast,
  emitHaptic,
  confirmTask,
  dismissTask,
  bindDialogBackdropClose,
  syncBackInterceptor,
  stopWriteAndScanBeforeTools,
  loadCards,
  commitCards,
  renderWallet: () => ctrls.wallet?.renderWallet?.(),
  renderWriteSources: () => ctrls.write?.renderWriteSources?.(),
  clearCreateForm: (fb, delBg) => ctrls.read?.clearCreateForm?.(fb, delBg),
  setFormStatus: (msg, err) => ctrls.read?.setFormStatus?.(msg, err),
  selectTab,
  setDesiredEmulation: (m, id) => ctrls.emulation?.setDesiredEmulation?.(m, id),
  reconcileEmulation: (hint) => ctrls.emulation?.reconcileEmulation?.(hint),
  changeUid: (card, restoreId, pendingHce) => ctrls.emulation?.changeUid?.(card, restoreId, pendingHce),
  showShareQr: (card, back) => ctrls.shareQr?.showShareQr?.(card, back),
  openColorPicker: (opts) => ctrls.colorPicker?.open?.(opts),
  onDefaultCardAppearanceChange: () => ctrls.read?.setCreateSwatch?.(getDefaultCardTheme(appState.cards)),
  stopLabTools,
  getLabCtrl: () => ctrls.lab,
  getProToolsCtrl: () => ctrls.proTools,
  onBuilderKindChanged: (kind) => ctrls.cardEditor?.handleBuilderKindChanged?.(kind),
}));

ctrls.motion = runBootStep("createMotion", () => createMotion(dock, names, () => appState.currentTab, chooseDockTab, walletLayouts)) || NOOP_MOTION;

ctrls.shareQr = runBootStep("createShareQr", () => createShareQrController({
  el,
  appState,
  showToast,
  sheet: (title, cancel) => ctrls.settings?.sheet?.(title, cancel),
  node: (tag, text, cls) => ctrls.settings?.node?.(tag, text, cls),
  action: (text, cb, cls) => ctrls.settings?.action?.(text, cb, cls),
  vaultBody: ctrls.settings?.vaultBody || el("vault-body"),
  closePanel: () => ctrls.settings?.closePanel?.(),
  openDetail: (btn, opts) => ctrls.settings?.openDetail?.(btn, opts),
  saveCandidate: (card, opts) => ctrls.settings?.saveCandidate?.(card, opts),
}));

ctrls.emulation = runBootStep("createEmulation", () => createEmulationController({
  el,
  rootEl,
  appState,
  motion: ctrls.motion,
  showToast,
  emitHaptic,
  syncBackInterceptor,
  syncWalletBadges: () => ctrls.wallet?.syncWalletBadges?.(),
  getDisplayCards: () => ctrls.wallet?.getDisplayCards?.() || appState.cards,
  setRootStatus: (msg, err) => ctrls.settings?.setRootStatus?.(msg, err),
  openEditSheet: (cardId) => ctrls.cardEditor?.openEditSheet?.(cardId),
}));

ctrls.wallet = runBootStep("createWallet", () => createWalletController({
  el,
  rootEl,
  appState,
  task,
  panel,
  walletLayouts,
  commitCards,
  emitHaptic,
  isGlobalInfoHidden: () => ctrls.settings?.isGlobalInfoHidden?.() ?? true,
  renderWriteSources: () => ctrls.write?.renderWriteSources?.(),
  stopWriteModeSafely: (opts) => ctrls.write?.stopWriteModeSafely?.(opts),
  renderFocusStage: () => ctrls.emulation?.renderFocusStage?.(),
  toggleInlineEmulation: (card) => ctrls.emulation?.toggleInlineEmulation?.(card),
  startEmulatingCard: (card) => ctrls.emulation?.startEmulatingCard?.(card),
  stopAllEmulationAndCloseFocus: (rect) => ctrls.emulation?.stopAllEmulationAndCloseFocus?.(rect),
  openCardMenu: (id, x, y) => ctrls.cardEditor?.openCardMenu?.(id, x, y),
  closeCardMenu: () => ctrls.cardEditor?.closeCardMenu?.(),
}));

ctrls.write = runBootStep("createWrite", () => createWriteController({
  el,
  appState,
  landscapeMedia,
  writeSessionCtrl,
  showToast,
  emitHaptic,
  confirmTask,
  isGlobalInfoHidden: () => ctrls.settings?.isGlobalInfoHidden?.() ?? true,
  selectTab,
  selectSplitTab,
  setScanPreviewCompact: (c) => ctrls.read?.setScanPreviewCompact?.(c),
  renderWallet: () => ctrls.wallet?.renderWallet?.(),
  stopLabTools,
  stopProTools,
  getProToolsCtrl: () => ctrls.proTools,
}));

ctrls.read = runBootStep("createRead", () => createReadController({
  cancelPendingRead: () => { interruptedRead = false; },
  el,
  appState,
  landscapeMedia,
  writeSessionCtrl,
  showToast,
  emitHaptic,
  confirmTask,
  commitCards,
  node: (tag, text, cls) => ctrls.settings?.node?.(tag, text, cls),
  dateLabel: (t) => ctrls.settings?.dateLabel?.(t) || "",
  selectTab,
  selectSplitTab,
  syncSticker: (id, snap) => ctrls.write?.syncSticker?.(id, snap),
  renderWallet: () => ctrls.wallet?.renderWallet?.(),
  renderWriteSources: () => ctrls.write?.renderWriteSources?.(),
  renderCreateBgPreview: () => ctrls.cardEditor?.renderCreateBgPreview?.(),
  saveCandidate: (card, opts) => ctrls.settings?.saveCandidate?.(card, opts),
  stopWriteModeSafely: (opts) => ctrls.write?.stopWriteModeSafely?.(opts),
  stopLabTools,
  stopProTools,
  getLabCtrl: () => ctrls.lab,
  getProToolsCtrl: () => ctrls.proTools,
}));

ctrls.cardEditor = runBootStep("createCardEditor", () => createCardEditorController({
  el,
  appState,
  landscapeMedia,
  showToast,
  emitHaptic,
  confirmTask,
  commitCards,
  recordCardUsage,
  syncBackInterceptor,
  getDistinctCardGroups: () => ctrls.wallet?.getDistinctCardGroups?.() || [],
  renderWallet: () => ctrls.wallet?.renderWallet?.(),
  renderWriteSources: () => ctrls.write?.renderWriteSources?.(),
  renderFocusStage: () => ctrls.emulation?.renderFocusStage?.(),
  startEmulatingCard: (card) => ctrls.emulation?.startEmulatingCard?.(card),
  stopAllEmulationAndCloseFocus: (rect) => ctrls.emulation?.stopAllEmulationAndCloseFocus?.(rect),
  setDesiredEmulation: (m, id) => ctrls.emulation?.setDesiredEmulation?.(m, id),
  reconcileEmulation: (hint) => ctrls.emulation?.reconcileEmulation?.(hint),
  updateClearButtonState: () => ctrls.read?.updateClearButtonState?.(),
  setFormStatus: (msg, err) => ctrls.read?.setFormStatus?.(msg, err),
  selectTab,
  selectSplitTab,
  showShareQr: (card, back) => ctrls.shareQr?.showShareQr?.(card, back),
  openColorPicker: (opts) => ctrls.colorPicker?.open?.(opts),
  getReadCtrl: () => ctrls.read,
  getLabCtrl: () => ctrls.lab,
  getProToolsCtrl: () => ctrls.proTools,
}));

// ---------------------------------------------------------------------------
// 4. Native Bridge Event Bus (window.__vaultEvents)
// ---------------------------------------------------------------------------
let writeFlashTimer = 0;
let tapTimer = 0;

window.__vaultEvents = {
  onArchive: (info) => ctrls.settings?.archiveResult?.(info),
  onSystemAppearanceChanged: () => window.refreshAppearance?.(),
  onHostResumed: () => recoverResumeSurface(),
  onBackPressed() {
    handleNativeBack();
  },

  onCardImagePicked(info) {
    ctrls.cardEditor?.handleCardImagePicked?.(info);
  },

  onReadInterrupted(info) {
    const active = ctrls.read?.getActiveReadScanSessionId?.();
    if (!active || active !== info?.scanSessionId) return;
    ctrls.read?.clearActiveReadScanSessionId?.();
    interruptedRead = info.reason === "pause";
    hwState.scanMode = false;
    ctrls.read?.updateScanUi?.();
  },

  onHardwareStatus(state) {
    if (typeof state?.statusSeq === "number") {
      if (state.statusSeq <= lastHwStatusSeq) return;
      lastHwStatusSeq = state.statusSeq;
    }
    // A newer sequence may still have been captured before the latest bridge call.
    // Check only fields present on this snapshot, never values left in hwState.
    const readId = ctrls.read?.getActiveReadScanSessionId?.();
    const writeId = writeSessionCtrl.getActive()?.sessionId;
    if (readId && typeof state.lastReadStartId === "string" && state.lastReadStartId !== readId) return;
    if (
      writeId &&
      typeof bridge?.startWriteModeWithGuard === "function" &&
      typeof state.lastWriteStartId === "string" &&
      state.lastWriteStartId !== writeId
    ) return;
    // A cancelled wallet write cannot be rearmed by a delayed active snapshot.
    if (state.writeMode && String(state.writeSessionId || "").startsWith("ws_") &&
        state.writeSessionId !== writeId) return;
    const prevHceId = hwState.activeHceId;
    const prevRootId = hwState.activeRootCardId;
    Object.assign(hwState, state);
    // Legacy bridges still report only the scan flag.
    if (typeof bridge?.startScanSession === "function") {
      const hceActivated = Boolean(hwState.activeHceId && !state.scanMode && (!prevHceId || hwState.activeHceId !== prevHceId));
      const blocked = !hwState.nfcEnabled || hwState.writeMode || hwState.proToolMode ||
        hwState.nfcMode === "pro" || hceActivated;
      if (blocked) {
        interruptedRead = false;
        ctrls.read?.clearActiveReadScanSessionId?.();
      }
      hwState.scanMode = Boolean(ctrls.read?.getActiveReadScanSessionId?.());
    }
    if (!hwState.nfcEnabled) {
      if (writeSessionCtrl.isBusy() || hwState.writeMode) {
        writeSessionCtrl.stop();
        hwState.writeMode = false;
        hwState.writeLabel = "";
      }
    } else if (!hwState.writeMode) {
      writeSessionCtrl.markHardwareIdle(() => {
        ctrls.write?.updateWriteUi?.();
      }, 6000);
    }
    if (!appState.transition && !appState.emulationIntentDirty) {
      ctrls.emulation?.syncDesiredFromHardware?.();
    }
    if (!hwState.activeHceId && !hwState.activeRootCardId && !appState.transition && appState.desiredEmulation.mode === "off") {
      appState.inlineCardId = "";
    } else if (hwState.activeHceId && hwState.activeHceId !== prevHceId && !appState.focusCardId && !appState.transition) {
      appState.inlineCardId = hwState.activeHceId;
    }
    const nfcOn = Boolean(hwState.nfcSupported && hwState.nfcEnabled);
    ctrls.emulation?.settleTransition?.();
    ctrls.emulation?.paintAdapter?.();
    if (!nfcOn && task.open) dismissTask();
    if (hwState.deviceModel) el("dev-model").textContent = hwState.deviceModel;
    el("root-active-uid").textContent = hwState.activeRootUid || "系统默认";
    ctrls.read?.updateScanUi?.();
    ctrls.write?.updateWriteUi?.();
    if (prevHceId !== hwState.activeHceId || prevRootId !== hwState.activeRootCardId) {
      ctrls.wallet?.syncWalletBadges?.();
      if (appState.focusCardId) ctrls.emulation?.renderFocusStage?.();
    }
  },

  onReaderUnavailable(info = null) {
    const hasScoped = isScopedUnavailableInfo(info);
    const readHandled = Boolean(ctrls.read?.handleReaderUnavailable?.(info));
    if (readHandled) interruptedRead = false;
    const labHandled = Boolean(ctrls.lab?.handleReaderUnavailable?.(info));
    const proHandled = Boolean(ctrls.proTools?.handleReaderUnavailable?.(info));
    const activeWrite = writeSessionCtrl.getActive() || writeSessionCtrl.getSettling();
    const matchesWrite = matchesUnavailableScope(info, {
      modes: ["write"],
      sessionKey: "writeSessionId",
      activeSessionId: activeWrite?.sessionId || "",
    });
    // Idle may arrive before the reader failure. Only a scoped ID can end reconciliation.
    const writeActive = writeSessionCtrl.isSettling()
      ? Boolean(info?.writeSessionId)
      : Boolean(hwState.writeMode || writeSessionCtrl.isLocked());
    const writeHandled = Boolean(matchesWrite && writeActive);
    if (writeHandled) {
      writeSessionCtrl.stop();
      hwState.writeMode = false;
      hwState.writeLabel = "";
      ctrls.write?.updateWriteUi?.();
    }
    if (!hasScoped || readHandled) {
      ctrls.read?.setFormStatus?.("读写模式启动失败，请检查系统 NFC 后重试", true);
    }
    if (!hasScoped || readHandled || labHandled || proHandled || writeHandled) {
      showToast("读写模式启动失败，请检查系统 NFC 后重试", true);
    }
  },

  onIncomingTag(info) {
    if (task.open) { dismissTask(); return; }
    // External system tag discovery NEVER satisfies an active Lab clone/inspect tool
    if (ctrls.proTools?.isToolSheetOpen?.()) {
      showToast("当前工具等待中，已忽略外部系统标签唤起", false);
      return;
    }
    if (panel.open || appState.editSheetOpen || appState.focusCardId || ctrls.read?.hasReadFormContent?.()) {
      showToast("当前内容已保留，请结束编辑后再读取", true);
      return;
    }
    if (appState.settingsSheetOpen) ctrls.settings?.setSettingsSheetOpen?.(false);
    if (landscapeMedia.matches) selectSplitTab("read", false);
    else selectTab("read", false);
    window.scrollTo(0, 0);
    if (!info.uid && !info.hasNdef) return ctrls.read?.setFormStatus?.("未能读取，请点击开始读取并重新贴卡", true);
    window.__vaultEvents.onTagScanned(info);
    ctrls.read?.setFormStatus?.("已从系统打开标签，可预览并保存", false);
  },

  onTagScanned(info) {
    const scanSid = String(info?.scanSessionId || "");
    if (scanSid.startsWith("lab_scan_")) return;
    const activeSid = ctrls.read?.getActiveReadScanSessionId?.() || "";
    const isLegacyFallbackScan =
      scanSid.startsWith("nat_scan_") &&
      typeof bridge?.startScanSession !== "function" &&
      Boolean(hwState.scanMode) &&
      !activeSid;
    const isOwnedReadSession =
      scanSid.startsWith("read_scan_") ||
      scanSid.startsWith("auto_scan_") ||
      scanSid.startsWith("kind_scan_") ||
      scanSid.startsWith("nat_scan_");
    // Sessioned reads (manual, auto, native) enforce strict single-shot ownership; empty scanSessionId (onIncomingTag) and active legacy setScanMode(true) fallback still pass through.
    if (scanSid && !isLegacyFallbackScan && (activeSid || isOwnedReadSession) && scanSid !== activeSid) {
      return;
    }
    ctrls.read?.clearActiveReadScanSessionId?.();
    interruptedRead = false;
    ctrls.read?.recordRead?.(info);
    if (activeSid || hwState.scanMode) {
      hwState.scanMode = false;
      ctrls.read?.updateScanUi?.();
      try { bridge?.setScanMode?.(false); } catch (err) { logError("app", err); }
    }
    if (panel.open || task.open || appState.editSheetOpen) return;
    ctrls.read?.applyScannedInfoToForm?.(info, false);
  },

  onTagWritten(res) {
    const resSid = String(res?.sessionId || "");
    // Strictly dispatch by sessionId ownership so callbacks NEVER cross between tools!
    if (resSid.startsWith("serial_")) {
      ctrls.proTools?.handleBatchSerialTagWritten?.(res);
      return;
    }
    if (resSid.startsWith("lab_lock_") || resSid.startsWith("lab_wipe_") || resSid.startsWith("lab_format_")) {
      if (typeof handleLabTagWritten === "function") handleLabTagWritten(res);
      return;
    }
    if (!resSid) {
      // Anonymous/legacy callback with no sessionId is rejected by all guarded write tools
      logError("write.unownedCallback", res?.label || "unknown");
      return;
    }

    const resolvedCb = writeSessionCtrl.resolveCallback(res);
    // Reject late/stale callbacks from previous sessions & duplicate opId deliveries BEFORE touching UI/counters!
    if (!resolvedCb.matched || resolvedCb.stale || resolvedCb.duplicate) {
      return;
    }

    const bar = el("write-result-bar");
    const radar = el("write-radar");
    const ok = Boolean(res?.ok);
    if (resolvedCb.fromSettling) ctrls.write?.updateWriteUi?.();

    bar.hidden = false;
    bar.dataset.ok = String(ok);
    radar.classList.remove("is-success", "is-error");
    radar.classList.add(ok ? "is-success" : "is-error");

    el("write-count-badge").hidden = true;
    const isCardWrite = res?.label === "batch" || res?.label === "write";
    const { sourceId, label, ndefBase64, operation } = resolvedCb.session;
    const writtenCard = isCardWrite && sourceId ? appState.cards.find((c) => c.id === sourceId) : null;
    ctrls.proTools?.recordStickerOutcome?.(res, operation, ndefBase64, writtenCard);
    if (ok && !isCardWrite) {
      writeSessionCtrl.stop();
      hwState.writeMode = false;
      hwState.writeLabel = "";
      ctrls.write?.updateWriteUi?.();
      el("write-result-msg").textContent = res.message;
    } else if (ok) {
      if (writtenCard) recordCardUsage(writtenCard.id);
      const prefix = label ? `「${label}」` : "";
      const msg = el("write-result-msg");
      msg.textContent = prefix + res.message;
      if (res.uid) {
        const uid = document.createElement("span");
        uid.className = "write-result-uid";
        uid.textContent = ` · UID ${res.uid}`;
        msg.append(uid);
      }
      if (res.label === "write") {
        // Single-shot targeted sync completed: clear pending target & stop session
        appState.pendingStickerSync = null;
        writeSessionCtrl.stop();
        hwState.writeMode = false;
        hwState.writeLabel = "";
        msg.append("（已完成指定同步并停止）");
        ctrls.write?.updateWriteUi?.();
      } else {
        appState.writeSessionCount += 1;
        msg.append(resolvedCb.fromSettling ? "（写入已结束）" : "（可移开或继续贴下一张）");
        el("write-count-badge").hidden = false;
        el("write-count-badge").textContent = `已写 ${appState.writeSessionCount} 张`;
      }
    } else {
      // Unconditionally clear active/settling write session on failure (covers write/batch/format/wipe)
      writeSessionCtrl.stop();
      hwState.writeMode = false;
      hwState.writeLabel = "";
      ctrls.write?.updateWriteUi?.();
      const msg = el("write-result-msg");
      const error = String(res?.message || "写入失败，请重新贴近贴纸");
      if (res.aborted && error.startsWith("目标贴纸 UID 不一致")) {
        msg.textContent = "目标贴纸 UID 不一致，已中止写入以防误覆盖";
        const detail = document.createElement("span");
        detail.className = "write-result-uid";
        detail.textContent = `（预期 ${resolvedCb.session.targetSnapshot?.uid || "未知"}，当前 ${res.uid || "未知"}）`;
        msg.append(detail);
      } else {
        msg.textContent = error;
      }
    }

    clearTimeout(writeFlashTimer);
    writeFlashTimer = setTimeout(() => {
      radar.classList.remove("is-success", "is-error");
    }, 2400);
  },

  onApduStatus(info) {
    if (info?.message) {
      hwState.lastApduStatus = info.message;
      if (appState.focusCardId) ctrls.emulation?.renderFocusStage?.();
    }
  },

  onEmulationTapped() {
    const tappedId = hwState.activeHceId || appState.focusCardId || appState.inlineCardId;
    if (tappedId) recordCardUsage(tappedId);
    const beacon = el("focus-beacon");
    if (beacon) {
      beacon.classList.remove("is-tapped");
      void beacon.offsetWidth;
      beacon.classList.add("is-tapped");
    }
    const activeInline = hwState.activeHceId || appState.inlineCardId || hwState.activeRootCardId;
    if (activeInline && !appState.focusCardId) {
      triggerInlineTapFeedback(activeInline);
    }
    clearTimeout(tapTimer);
    tapTimer = setTimeout(() => {
      beacon?.classList.remove("is-tapped");
    }, 1450);
  },

  onRootProbe(info) {
    appState.rootProbing = false;
    appState.rootProbedOnce = true;
    const ok = Boolean(info.hasRoot);
    appState.rootAvailable = ok;
    const btn = el("root-refresh");
    if (btn) {
      btn.disabled = false;
      btn.textContent = "重新检测";
    }
    const hint = el("root-menu-hint");
    if (hint) {
      hint.textContent = ok ? "Root 已授权" : "未 Root";
      hint.dataset.on = String(ok);
    }
    el("root-dot").dataset.on = String(ok);
    el("root-state").textContent = ok ? "已授权 (uid=0)" : "未授权";
    el("root-active-uid").textContent = info.activeRootUid || "系统默认";
    el("sync-sak").checked = Boolean(info.syncSak);
    if (el("sync-full-rf")) el("sync-full-rf").checked = Boolean(info.syncFullRf);
    el("root-log").textContent = info.log || "—";
    if (appState.focusCardId) ctrls.emulation?.renderFocusStage?.();

    const select = el("conf-select");
    select.replaceChildren();
    const list = Array.isArray(info.configs) ? info.configs : [];
    if (list.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = ok ? "未找到 libnfc 配置文件" : "需授予 Root 后扫描";
      select.append(opt);
    } else {
      for (const item of list) {
        const opt = document.createElement("option");
        opt.value = item.path;
        const tag = item.hasNxpCore ? " ★" : (item.hasNxpKeys ? " (NXP)" : "");
        opt.textContent = `${item.path}${tag}`;
        if (item.path === info.selectedPath) opt.selected = true;
        select.append(opt);
      }
    }
  },

  onRootAction(res) {
    if (res?.log) el("root-log").textContent = res.log;
    if (appState.transition) {
      appState.transition.result = res;
      appState.transition.label = "等待 NFC 恢复…";
      ctrls.emulation?.paintAdapter?.();
      ctrls.emulation?.settleTransition?.();
    } else {
      const rawMsg = res?.message || "操作结束";
      const isErr = !res?.ok;
      ctrls.settings?.setRootStatus?.(rawMsg, isErr);
      if (isErr) {
        const logEl = el("root-log");
        if (logEl && !res?.log) logEl.textContent = `[${new Date().toLocaleTimeString()}] ${rawMsg}`;
        const shortLine = rawMsg.split(/\r?\n/)[0].trim();
        showToast(shortLine.length > 26 ? "Root 操作失败，详细日志见 NFC 工具" : `${shortLine}（日志见 NFC 工具）`, true);
      }
    }
    if (!appState.rootProbedOnce || !res?.ok) {
      bridge?.probeRootAsync();
    }
  },

  onQrImage(res) {
    if (!res) return;
    if (res.error) {
      ctrls.shareQr?.setQrImportStatus?.(res.error, true);
      showToast(res.error, true);
      return;
    }
    if (res.code) {
      ctrls.shareQr?.importShareCode?.(res.code);
    }
  },
};

window.__vaultEvents.onShortcutAction = (info) => {
  const card = appState.cards.find((c) => c.id === info?.cardId);
  if (!card) return;
  const outcome = resolveShortcutActionOutcome(info, card.name);
  if (outcome.action === "hce") {
    selectTab("cards", false);
    ctrls.emulation?.startEmulatingCard?.(card);
    return;
  }
  if (outcome.recordUsage) {
    recordCardUsage(card.id);
  }
  if (outcome.toastText) {
    showToast(outcome.toastText, outcome.isError);
  }
};

// ---------------------------------------------------------------------------
// 5. Workshop, Pro Tools & Cloud Sync Controllers
// ---------------------------------------------------------------------------

// Load persisted settings & cards before mounting ProTools so sticker assets / UID rules see live cards
runBootStep("loadSettings", () => ctrls.settings?.loadSettings?.());
runBootStep("applySettings", () => ctrls.settings?.applySettings?.());
runBootStep("initSmoothDetailsAccordions", () => initSmoothDetailsAccordions());
runBootStep("loadCards", () => loadCards());

function selectWriteWithCard(cardId) {
  appState.pendingStickerSync = null;
  appState.selectedWriteSourceId = cardId;
  ctrls.write?.renderWriteSources?.();
  if (landscapeMedia.matches) selectSplitTab("write", true, true);
  else selectTab("write", true, true);
}

ctrls.lab = runBootStep("createLab", () => createLabController({
  el,
  rootEl,
  showToast,
  confirmTask,
  commitCards,
  renderWallet: () => ctrls.wallet?.renderWallet?.(),
  renderWriteSources: () => ctrls.write?.renderWriteSources?.(),
  openDetail: (btn, opts) => ctrls.settings?.openDetail?.(btn, opts),
  lookupStickerAsset: (uid) => ctrls.proTools?.lookupStickerAsset?.(uid) || null,
  recordStickerOutcome: (...args) => ctrls.proTools?.recordStickerOutcome?.(...args),
  closeToolSheet: () => ctrls.proTools?.closeToolSheet?.(),
  shouldRememberTemplateDraft: () => Boolean(appState.userSettings.rememberTemplateDraft),
  onInlineFormMutated: () => {
    if (appState.editSheetOpen) ctrls.read?.updateFormCapacityHint?.();
    else ctrls.read?.updateClearButtonState?.();
  },
  setFormStatus: (msg, err) => (appState.editSheetOpen ? ctrls.cardEditor?.setEditStatus?.(msg, err) : ctrls.read?.setFormStatus?.(msg, err)),
  getActiveNameInput: () => (appState.editSheetOpen ? el("edit-name") : el("card-name")),
  stopProTools: (silent) => ctrls.proTools?.stopProTools?.(silent),
  selectWriteWithCard,
}));

ctrls.proTools = runBootStep("createProTools", () => createProToolsController({
  el,
  rootEl,
  showToast,
  confirmTask,
  getCards: () => appState.cards,
  commitCards,
  renderWallet: () => ctrls.wallet?.renderWallet?.(),
  renderWriteSources: () => ctrls.write?.renderWriteSources?.(),
  openDetail: (btn, opts) => ctrls.settings?.openDetail?.(btn, opts),
  onFillTransitToForm(res, smartName) {
    if (!res || !res.uid) return;
    appState.transitFormFilled = true;
    ctrls.read?.setKind?.("uid", { keepExpandedPreview: true });
    el("input-uid").value = res.uid;
    el("card-name").value = smartName || res.cardName || "智能卡";
    ctrls.read?.syncUidFieldVisibility?.();
    ctrls.read?.updateClearButtonState?.();
    ctrls.read?.setFormStatus?.(`已填充「${el("card-name").value}」到表单，可保存至卡包`, false);
    showToast(`已填充「${el("card-name").value}」`, false);
    el("card-name")?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  },
  selectWriteWithCard,
  syncSticker: (id, snap) => ctrls.write?.syncSticker?.(id, snap),
  triggerCardLocalById(cardId) {
    const c = appState.cards.find((x) => x.id === cardId);
    if (c) ctrls.cardEditor?.triggerCardLocal?.(c);
  },
  stopLabTools: (silent) => ctrls.lab?.stopLabTools?.(silent),
  clearLabTemplateForm: (k) => ctrls.lab?.clearTemplateForm?.(k),
  applyCustomRootRf: (spec) => ctrls.emulation?.applyCustomRootRf?.(spec),
  isReadPanelActive: () => appState.currentTab === "read" || (landscapeMedia.matches && appState.splitTab === "read"),
  shouldRememberTemplateDraft: () => Boolean(appState.userSettings.rememberTemplateDraft),
  onInlineFormMutated: () => {
    if (appState.editSheetOpen) ctrls.read?.updateFormCapacityHint?.();
    else ctrls.read?.updateClearButtonState?.();
  },
  setFormStatus: (msg, err) => (appState.editSheetOpen ? ctrls.cardEditor?.setEditStatus?.(msg, err) : ctrls.read?.setFormStatus?.(msg, err)),
  getActiveNameInput: () => (appState.editSheetOpen ? el("edit-name") : el("card-name")),
  emitHaptic,
  syncBackInterceptor,
  syncPageScrollLock,
  dismissTask,
  stopWriteAndScanBeforeTools,
  onOpenRootStatus() {
    if (appState.userSettings.autoProbeRoot !== false && !appState.rootProbedOnce) {
      ctrls.settings?.triggerRootProbe?.(false);
    }
  },
}));

ctrls.sync = runBootStep("initSync", () => initSyncAndSecurity({
  el,
  showToast,
  sheet: (title, cancel) => ctrls.settings?.sheet?.(title, cancel),
  row: (k, v) => ctrls.settings?.row?.(k, v),
  node: (tag, text, cls) => ctrls.settings?.node?.(tag, text, cls),
  action: (text, cb, cls) => ctrls.settings?.action?.(text, cb, cls),
  vaultBody: ctrls.settings?.vaultBody || el("vault-body"),
  closePanel: () => ctrls.settings?.closePanel?.(),
  reloadCards: loadCards,
  renderWallet: () => ctrls.wallet?.renderWallet?.(),
  renderWriteSources: () => ctrls.write?.renderWriteSources?.(),
  syncWalletEmulationBadges: () => ctrls.wallet?.syncWalletBadges?.(),
  renderFocusStage: () => ctrls.emulation?.renderFocusStage?.(),
  stopAllEmulationAndCloseFocus: (rect) => ctrls.emulation?.stopAllEmulationAndCloseFocus?.(rect),
  getFocusCardId: () => appState.focusCardId,
  clearInlineEmulation: (includeRoot = false) => {
    if (includeRoot || (!hwState.activeRootCardId && appState.desiredEmulation.mode !== "root")) {
      appState.inlineCardId = "";
    }
  },
  onExternalHceStopped: (includeRoot = false) => {
    ctrls.emulation?.clearPendingRootSwipe?.();
    if (includeRoot || appState.desiredEmulation.mode === "hce") {
      appState.focusAutoEmulate = false;
      appState.desiredEmulation = { mode: "off", cardId: "" };
      appState.emulationIntentDirty = false;
    }
    if (appState.transition?.pendingHceCard) {
      appState.transition.pendingHceCard = null;
    }
  },
  stopLabTools,
  isReadOnly: () => appState.cardsReadOnly,
}));

// ---------------------------------------------------------------------------
// 6. Cold-Start Boot Sequence (fail-safe: NEVER strands html.is-booting or hides dock)
// ---------------------------------------------------------------------------
  runBootStep("renderWallet", () => ctrls.wallet?.renderWallet?.());
  runBootStep("setCreateSwatch", () => ctrls.read?.setCreateSwatch?.(getDefaultCardTheme(appState.cards)));
  runBootStep("renderCreateBgPreview", () => ctrls.cardEditor?.renderCreateBgPreview?.());
  runBootStep("updateScanUi", () => ctrls.read?.updateScanUi?.());
  runBootStep("renderWriteSources", () => ctrls.write?.renderWriteSources?.());
  runBootStep("updateClearButtonState", () => ctrls.read?.updateClearButtonState?.());
  runBootStep("syncBackInterceptor", () => syncBackInterceptor());
  runBootStep("checkFirstLaunchDisclaimer", () => ctrls.settings?.checkFirstLaunchDisclaimer?.());
  surfaceBootErrorsIfAny();

  if (appState.userSettings.autoProbeRoot !== false) {
    setTimeout(() => {
      if (!appState.rootProbedOnce) ctrls.settings?.triggerRootProbe?.(true);
    }, 450);
  }
} finally {
  let readyNotified = false;
  const finishBoot = () => {
    if (readyNotified) return;
    readyNotified = true;
    try {
      bridge?.onAppReady?.();
    } catch (err) {
      logError("onAppReady", err);
    }
    rootEl.classList.remove("is-booting");
  };
  requestAnimationFrame(finishBoot);
  setTimeout(finishBoot, 120);
}
