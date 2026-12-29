/**
 * emulation_controller.mjs — Decoupled HCE/Root Emulation Engine & Fullscreen Focus Stage.
 * Unidirectional DAG Level 2.
 */
import { bridge, hwState } from "./nfc.mjs";
import { logError } from "./storage.mjs";
import {
  applyCardBgStyle,
  applyCardThemeVisual,
  base64ByteLength,
  bgUrlFor,
  getGlyphBitmapUrl,
  normalizeCardPattern,
  resolveCardGlyph,
} from "./app_state.mjs";


/**
 * Pure helper: computes live 1:1 carousel drag transforms for the active focus card
 * and its adjacent neighbor card (or rubber-band damping at list edges).
 */
export function computeFocusCarouselFrame({ dx = 0, slotStep = 360, hasNeighbor = false, dragDelta = 0 } = {}) {
  const step = Math.max(120, Number(slotStep) || 360);
  const rawDx = Number(dx) || 0;
  if (!hasNeighbor || !dragDelta) {
    const moveX = Math.sign(rawDx) * Math.min(64, Math.abs(rawDx) * 0.26);
    return {
      delta: 0,
      slotStep: step,
      fcX: moveX,
      fcScale: 1,
      fcOp: 1,
      nbX: 0,
      nbScale: 0.94,
      nbOp: 0,
      progress: 0,
    };
  }
  const dirDelta = dragDelta > 0 ? 1 : -1;
  const clampedDx = Math.max(-step, Math.min(step, rawDx));
  const progress = Math.min(1, Math.abs(clampedDx) / step);
  return {
    delta: dirDelta,
    slotStep: step,
    fcX: clampedDx,
    fcScale: 1 - progress * 0.045,
    fcOp: 1 - progress * 0.14,
    nbX: clampedDx + dirDelta * step,
    nbScale: 0.94 + progress * 0.06,
    nbOp: 0.72 + progress * 0.28,
    progress,
  };
}

/**
 * Pure helper: determines whether a horizontal swipe release should commit to the neighbor card
 * based on displacement ratio OR directional flick velocity (px/ms).
 */
export function shouldCommitFocusSwipe({ dx = 0, vx = 0, slotStep = 360, hasNeighbor = false } = {}) {
  if (!hasNeighbor) return false;
  const step = Math.max(120, Number(slotStep) || 360);
  const absDx = Math.abs(Number(dx) || 0);
  const v = Number(vx) || 0;
  if (absDx > Math.max(52, step * 0.24)) return true;
  if (Math.abs(v) > 0.36 && absDx > 18 && Math.sign(v) === Math.sign(dx)) return true;
  return false;
}

export function createEmulationController(ctx) {
  const {
    el,
    rootEl,
    appState,
    motion,
    showToast,
    emitHaptic,
    syncBackInterceptor,
    syncWalletBadges,
    getDisplayCards,
    setRootStatus,
    openEditSheet,
  } = ctx;

  let focusSessionToken = 0;
  let focusOpenRenderTimer = null;
  let focusSwitchAnim = null;
  let focusNeighborAnim = null;
  let focusSpringAnim = null;
  let focusSwitchToken = 0;
  let focusSwitchVisualLock = false;
  let renderedNeighborId = "";

  let focusOpenedAt = 0;
  // Decoupled target-state convergence: UI interactions NEVER block on Root HAL restarts.
  let rootSwipeSettleTimer = 0;
  let customRfCard = null;
  let customRfDirty = false;

  function clearPendingRootSwipe() {
    if (rootSwipeSettleTimer) {
      clearTimeout(rootSwipeSettleTimer);
      rootSwipeSettleTimer = 0;
    }
  }

  function getDesiredCard() {
    const id = appState.desiredEmulation.cardId;
    if (!id) return null;
    if (id === "__custom_rf__") {
      if (customRfCard) return customRfCard;
      if (hwState.activeRootUid) {
        return {
          id: "__custom_rf__",
          name: "自定义射频参数",
          kind: "uid",
          uid: hwState.activeRootUid,
          sak: "",
          atqa: "",
          ats: "",
        };
      }
      return null;
    }
    return appState.cards.find((c) => c.id === id) || null;
  }

  function hasHardwareRootActive() {
    return Boolean(hwState.activeRootCardId || hwState.activeRootUid);
  }

  function syncDesiredFromHardware() {
    appState.emulationIntentDirty = false;
    if (hwState.activeRootCardId) {
      appState.desiredEmulation = { mode: "root", cardId: hwState.activeRootCardId };
    } else if (hwState.activeHceId) {
      appState.desiredEmulation = { mode: "hce", cardId: hwState.activeHceId };
    } else {
      appState.desiredEmulation = { mode: "off", cardId: "" };
    }
  }

  function isTransitionAlignedWithDesired(op, desired = appState.desiredEmulation) {
    if (!op || !desired) return true;
    if (op.isRestore) {
      return desired.mode === "off" || desired.mode === "hce";
    }
    if (desired.mode !== "root" || desired.cardId !== op.targetCardId) return false;
    if (desired.cardId === "__custom_rf__" && customRfDirty) return false;
    return true;
  }

  function setDesiredEmulation(mode, cardId = "") {
    const nextMode = mode === "root" || mode === "hce" ? mode : "off";
    const nextCardId = nextMode === "off" ? "" : String(cardId || "");
    appState.desiredEmulation = { mode: nextMode, cardId: nextCardId };
    appState.emulationIntentDirty = true;
    if (appState.transition) {
      const dCard = getDesiredCard();
      appState.transition.pendingHceCard = (appState.transition.isRestore && nextMode === "hce" && dCard?.ndefBase64) ? dCard : null;
      if (!appState.transition.result) {
        appState.transition.label = appState.transition.isRestore
          ? (appState.transition.pendingHceCard ? "正在切换卡片…" : "正在还原 NFC…")
          : (nextMode === "root" && nextCardId === appState.transition.targetCardId ? "正在开启 Root 模拟…" : "正在切换卡片…");
      }
    }
    paintAdapter();
    syncWalletBadges();
    if (appState.focusCardId) renderFocusStage();
  }

  function paintAdapter() {
    const on = hwState.nfcSupported && hwState.nfcEnabled;
    el("nfc-dot").dataset.on = String(!!on && !appState.transition);
    el("nfc-label").textContent = appState.transition ? appState.transition.label :
      !hwState.nfcSupported ? "无 NFC" : on ? "NFC 就绪" : "NFC 关闭";
    el("nfc-off-banner").hidden = !!on || !!appState.transition;
    syncWalletBadges();
    if (appState.focusCardId) renderFocusStage();
  }

  function reconcileEmulation(restoreHintCardId = "") {
    clearPendingRootSwipe();
    const dMode = appState.desiredEmulation.mode;
    const dCard = getDesiredCard();

    if (appState.transition) {
      // Stop lingering HCE immediately if user no longer desires HCE, while letting Root op finish safely
      if (dMode !== "hce" && hwState.activeHceId) {
        try { bridge?.stopHceEmulation?.(); } catch (err) { logError("app.reconcileStopHce", err); }
        hwState.activeHceId = "";
      }
      paintAdapter();
      syncWalletBadges();
      if (appState.focusCardId) renderFocusStage();
      return true;
    }

    const curRootId = hwState.activeRootCardId || "";
    const rootActive = hasHardwareRootActive();

    if (dMode === "off") {
      if (hwState.activeHceId) {
        try { bridge?.stopHceEmulation?.(); } catch (err) { logError("app.reconcileStopHce", err); }
        hwState.activeHceId = "";
      }
      if (rootActive) {
        return changeUid(null, curRootId || restoreHintCardId);
      }
      appState.emulationIntentDirty = false;
      syncWalletBadges();
      if (appState.focusCardId) renderFocusStage();
      return true;
    }

    if (dMode === "hce") {
      if (!dCard || !dCard.ndefBase64) {
        appState.desiredEmulation = { mode: "off", cardId: "" };
        return reconcileEmulation(restoreHintCardId);
      }
      if (rootActive) {
        if (hwState.activeHceId) {
          try { bridge?.stopHceEmulation?.(); } catch (err) { logError("app.reconcileStopHce", err); }
          hwState.activeHceId = "";
        }
        return changeUid(null, curRootId || restoreHintCardId, dCard);
      }
      if (hwState.activeHceId !== dCard.id) {
        hwState.activeHceId = dCard.id;
        try { bridge?.activateHceCard(dCard.id, dCard.name || "NFC 贴纸", dCard.ndefBase64); } catch (err) { logError("app.reconcileStartHce", err); }
      }
      appState.emulationIntentDirty = false;
      syncWalletBadges();
      if (appState.focusCardId) renderFocusStage();
      return true;
    }

    if (dMode === "root") {
      if (!dCard || !dCard.uid) {
        appState.desiredEmulation = { mode: "off", cardId: "" };
        return reconcileEmulation(restoreHintCardId);
      }
      if (hwState.activeHceId) {
        try { bridge?.stopHceEmulation?.(); } catch (err) { logError("app.reconcileStopHce", err); }
        hwState.activeHceId = "";
      }
      if (curRootId === dCard.id && rootActive && (dCard.id !== "__custom_rf__" || !customRfDirty)) {
        appState.emulationIntentDirty = false;
        syncWalletBadges();
        if (appState.focusCardId) renderFocusStage();
        return true;
      }
      if (!hwState.nfcEnabled) {
        showToast("请先开启系统 NFC", true);
        syncDesiredFromHardware();
        syncWalletBadges();
        if (appState.focusCardId) renderFocusStage();
        return false;
      }
      if (appState.rootProbedOnce && !appState.rootAvailable) {
        showToast("未检测到 Root 权限，无法开启卡号模拟", true);
        syncDesiredFromHardware();
        syncWalletBadges();
        if (appState.focusCardId) renderFocusStage();
        return false;
      }
      return changeUid(dCard);
    }
    return true;
  }

  // A completed command and an enabled adapter are separate signals.
  function settleTransition(timeout = false) {
    if (!appState.transition) return;
    const op = appState.transition;
    const result = op.result;
    if (!timeout && (!result || (result.ok && !hwState.nfcEnabled))) return;
    clearTimeout(op.timer);
    appState.transition = null;
    const rawMsg = timeout ? "NFC 状态确认超时，请检查系统开关" :
      result.message || (result.ok ? "操作完成" : "操作失败");
    const isErr = timeout || !result.ok;

    if (!isErr) {
      if (op.isRestore) {
        hwState.activeRootCardId = "";
        hwState.activeRootUid = "";
        if (appState.inlineCardId === op.animCardId) appState.inlineCardId = "";
      } else if (op.targetCardId) {
        hwState.activeRootCardId = op.targetCardId;
        if (result?.uid || op.targetUid) {
          hwState.activeRootUid = result?.uid || op.targetUid;
        }
        appState.rootAvailable = true;
      }
    } else {
      if (op.targetCardId && appState.inlineCardId === op.targetCardId) appState.inlineCardId = "";
      if (appState.desiredEmulation.cardId && appState.inlineCardId === appState.desiredEmulation.cardId) appState.inlineCardId = "";
      syncDesiredFromHardware();
    }

    const aligned = !isErr && isTransitionAlignedWithDesired(op, appState.desiredEmulation);
    if (!isErr && !aligned) {
      // Intermediate Root step was superseded by newer user intent: converge silently without stale toast!
      const prevAnimId = op.targetCardId || op.animCardId || "";
      reconcileEmulation(prevAnimId);
      paintAdapter();
      syncWalletBadges();
      if (appState.focusCardId) renderFocusStage();
      setRootStatus(rawMsg, false);
      return;
    }

    if (!isErr && op.isRestore && appState.desiredEmulation.mode === "hce") {
      reconcileEmulation();
    } else if (!isErr) {
      appState.emulationIntentDirty = false;
    }

    paintAdapter();
    syncWalletBadges();
    if (appState.focusCardId) renderFocusStage();
    setRootStatus(rawMsg, isErr);
    if (isErr) {
      const logEl = el("root-log");
      const stamp = new Date().toLocaleTimeString();
      const detail = [result?.log, rawMsg].filter(Boolean).join("\n");
      if (logEl && detail) logEl.textContent = `[${stamp}] ${detail}`;
      const shortLine = rawMsg.split(/\r?\n/)[0].trim();
      const toastMsg = shortLine.length > 26
        ? "Root 操作失败，详细日志见 NFC 工具"
        : `${shortLine}（日志见 NFC 工具）`;
      showToast(toastMsg, true);
    }
  }

  function changeUid(card = null, restoreCardId = "", pendingHceCard = null) {
    if (appState.transition) return false;
    if (!hwState.nfcEnabled) { showToast("请先开启系统 NFC", true); return false; }
    if (card && hwState.activeHceId) {
      try { bridge?.stopHceEmulation?.(); } catch (err) { logError("app.stopHceBeforeRoot", err); }
      hwState.activeHceId = "";
    }
    if (card?.id === "__custom_rf__") customRfDirty = false;
    const op = {
      label: card ? "正在开启 Root 模拟…" : (pendingHceCard ? "正在切换卡片…" : "正在还原 NFC…"),
      targetCardId: card ? card.id : "",
      targetUid: card ? (card.uid || "") : "",
      animCardId: card ? card.id : (restoreCardId || hwState.activeRootCardId || ""),
      pendingHceCard: !card && pendingHceCard?.ndefBase64 ? pendingHceCard : null,
      isRestore: !card,
    };
    appState.transition = op;
    op.timer = setTimeout(() => { if (appState.transition === op) settleTransition(true); }, 20000);
    paintAdapter();
    syncWalletBadges();
    if (appState.focusCardId) renderFocusStage();
    try {
      if (card) {
        if (typeof bridge.applyRootUidFullAsync === "function") {
          bridge.applyRootUidFullAsync(card.id, card.uid, card.sak || "", card.atqa || "", card.ats || "");
        } else {
          bridge.applyRootUidAsync(card.id, card.uid, card.sak || "");
        }
      } else {
        bridge.restoreRootUidAsync();
      }
      return true;
    } catch {
      op.result = { ok: false, message: "无法启动操作" };
      settleTransition();
      return false;
    }
  }

  /**
   * Routes manual Root Full RF overrides through the unified desiredEmulation / transition state machine
   * so HCE mutual exclusion, transition settlement, badges, and NFC/Root checks stay consistent.
   */
  function applyCustomRootRf({ uid, sak = "", atqa = "", ats = "" } = {}) {
    const cleanUid = String(uid || "").trim();
    if (!cleanUid) return false;
    customRfCard = {
      id: "__custom_rf__",
      name: "自定义射频参数",
      kind: "uid",
      uid: cleanUid,
      sak: String(sak || "").trim(),
      atqa: String(atqa || "").trim(),
      ats: String(ats || "").trim(),
    };
    customRfDirty = true;
    appState.inlineCardId = "";
    setDesiredEmulation("root", "__custom_rf__");
    return reconcileEmulation();
  }

  function stopEmulationOnly(withHaptic = false, restoreHintCardId = "") {
    hwState.lastApduStatus = "";
    appState.inlineCardId = "";
    setDesiredEmulation("off");
    reconcileEmulation(restoreHintCardId);
    if (withHaptic) emitHaptic(false);
  }

  function toggleInlineEmulation(card) {
    if (!card) return;
    const isDesiredThis = appState.desiredEmulation.mode !== "off" && appState.desiredEmulation.cardId === card.id;
    const isSettledActive = !appState.transition && (card.id === hwState.activeHceId || card.id === hwState.activeRootCardId);
    if (isDesiredThis || isSettledActive) {
      stopEmulationOnly(true, card.id);
      return;
    }
    hwState.lastApduStatus = "";
    if (card.ndefBase64) {
      appState.inlineCardId = card.id;
      emitHaptic(false);
      setDesiredEmulation("hce", card.id);
      reconcileEmulation();
    } else if (card.uid) {
      if (!hwState.nfcEnabled && !appState.transition) return showToast("请先开启系统 NFC", true);
      if (appState.rootProbedOnce && !appState.rootAvailable) return showToast("未检测到 Root 权限，无法开启卡号模拟", true);
      appState.inlineCardId = card.id;
      emitHaptic(false);
      setDesiredEmulation("root", card.id);
      if (!reconcileEmulation()) {
        appState.inlineCardId = "";
        syncWalletBadges();
      }
    } else {
      openEditSheet(card.id);
    }
  }

  function resetNeighborCard() {
    const nb = el("focus-card-neighbor");
    if (nb) {
      nb.hidden = true;
      nb.style.transition = "";
      nb.style.transform = "";
      nb.style.opacity = "";
      nb.style.willChange = "";
    }
    renderedNeighborId = "";
  }

  function cancelFocusAnimations() {
    focusSwitchToken += 1;
    focusSwitchVisualLock = false;
    if (focusSwitchAnim) {
      try { focusSwitchAnim.cancel(); } catch (err) { logError("app", err); }
      focusSwitchAnim = null;
    }
    if (focusNeighborAnim) {
      try { focusNeighborAnim.cancel(); } catch (err) { logError("app", err); }
      focusNeighborAnim = null;
    }
    if (focusSpringAnim) {
      try { focusSpringAnim.cancel(); } catch (err) { logError("app", err); }
      focusSpringAnim = null;
    }
    if (focusOpenRenderTimer) {
      clearTimeout(focusOpenRenderTimer);
      focusOpenRenderTimer = null;
    }
    const fc = el("focus-card");
    if (fc) {
      fc.classList.remove("is-pressing");
      fc.style.transition = "";
      fc.style.transform = "";
      fc.style.opacity = "";
      fc.style.willChange = "";
    }
    resetNeighborCard();
  }

  function settleInFlightFocusSwitch() {
    if (!focusSwitchVisualLock && !focusSwitchAnim && !focusNeighborAnim && !focusSpringAnim) return;
    cancelFocusAnimations();
    if (appState.focusCardId) {
      renderFocusStage();
      syncWalletBadges();
      const flying = [...document.querySelectorAll(".wallet-card")].find(c => c.dataset.cardId === appState.focusCardId);
      document.querySelectorAll(".wallet-card.is-flight-source").forEach(c => c.classList.remove("is-flight-source"));
      flying?.classList.add("is-flight-source");
    }
  }

  function startEmulatingCard(card) {
    if (!card) return;
    clearPendingRootSwipe();
    cancelFocusAnimations();
    hwState.lastApduStatus = "";

    if (!card.ndefBase64 && !card.uid) {
      appState.focusCardId = null;
      openEditSheet(card.id);
      return;
    }

    // Switching from Card A (inline) -> Card B (fullscreen) clears Card A's inline ownership
    if (appState.inlineCardId && appState.inlineCardId !== card.id) {
      appState.inlineCardId = "";
    }
    const token = ++focusSessionToken;
    appState.focusCardId = card.id;

    // Option 1: tapping a card into fullscreen auto-targets emulation (HCE or Root), always interruptible!
    if (card.ndefBase64) {
      appState.focusAutoEmulate = true;
      appState.desiredEmulation = { mode: "hce", cardId: card.id };
      appState.emulationIntentDirty = true;
    } else if (card.uid && (hwState.nfcEnabled || appState.transition) && (!appState.rootProbedOnce || appState.rootAvailable)) {
      appState.focusAutoEmulate = true;
      appState.desiredEmulation = { mode: "root", cardId: card.id };
      appState.emulationIntentDirty = true;
    } else {
      appState.focusAutoEmulate = false;
      appState.desiredEmulation = { mode: "off", cardId: "" };
      appState.emulationIntentDirty = true;
    }

    focusOpenedAt = Date.now();
    el("focus-tap-badge").classList.remove("is-visible");
    el("focus-beacon").classList.remove("is-tapped");
    renderFocusStage();
    el("focus-stage").classList.add("is-open");
    el("focus-stage").setAttribute("aria-hidden", "false");
    rootEl.classList.add("is-focus-open");
    motion.focus(appState.focusCardId, true);

    // Defer synchronous Android WebView IPC bridge calls by 1 frame so GPU animation starts with 0ms stall!
    requestAnimationFrame(() => {
      if (token !== focusSessionToken || appState.focusCardId !== card.id) return;
      emitHaptic(false);
      reconcileEmulation();
      try { bridge?.setKeepScreenOn?.(Boolean(appState.userSettings.keepAwake)); } catch (err) { logError("app", err); }
      syncBackInterceptor();
      syncWalletBadges();
    });
  }

  function stopAllEmulationAndCloseFocus(releaseRect = null) {
    if (!appState.focusCardId) return;
    clearPendingRootSwipe();
    cancelFocusAnimations();
    const token = ++focusSessionToken;
    const closingId = appState.focusCardId;
    const closingCard = appState.cards.find((c) => c.id === closingId);
    const isRootInvolved = Boolean(
      hasHardwareRootActive() ||
      appState.transition ||
      appState.desiredEmulation.mode === "root" ||
      (closingCard && closingCard.uid && !closingCard.ndefBase64)
    );
    const keepInline = !isRootInvolved && Boolean(closingId && closingId === appState.inlineCardId);
    appState.focusCardId = null;
    appState.focusAutoEmulate = false;
    el("focus-tap-badge").classList.remove("is-visible");
    el("focus-beacon").classList.remove("is-tapped");
    el("focus-stage").classList.remove("is-open");
    el("focus-stage").setAttribute("aria-hidden", "true");
    rootEl.classList.remove("is-focus-open");
    motion.focus(closingId, false, releaseRect);

    if (!keepInline) {
      appState.inlineCardId = "";
      setDesiredEmulation("off");
    }

    // Defer native teardown IPC by 1 frame so close flight launches immediately on the GPU compositor!
    requestAnimationFrame(() => {
      if (token !== focusSessionToken) {
        syncWalletBadges();
        return;
      }
      try { bridge?.setKeepScreenOn?.(false); } catch (err) { logError("app", err); }
      if (keepInline) {
        emitHaptic(false);
        syncWalletBadges();
      } else {
        emitHaptic(false);
        reconcileEmulation(closingId);
      }
      syncBackInterceptor();
    });
  }

  function paintFocusCardSurface(cardEl, card) {
    if (!cardEl || !card) return;
    const cardTheme = card.theme || "copper";
    applyCardThemeVisual(cardEl, cardTheme);
    const cardPat = normalizeCardPattern(card.pattern);
    cardEl.dataset.cardPattern = cardPat;

    const glyphEl = cardEl.querySelector(".card-pattern-glyph");
    if (glyphEl) {
      if (cardPat === "glyph" && !card.bgImage) {
        glyphEl.src = getGlyphBitmapUrl(resolveCardGlyph(card), cardTheme, false);
        glyphEl.hidden = false;
      } else {
        glyphEl.removeAttribute("src");
        glyphEl.hidden = true;
      }
    }

    const hasCustomBg = Boolean(card.bgImage);
    cardEl.classList.toggle("has-custom-bg", hasCustomBg);
    const bgImg = cardEl.querySelector(".card-bg-img");
    if (bgImg) {
      if (hasCustomBg) {
        bgImg.src = bgUrlFor(card.bgImage);
        bgImg.hidden = false;
      } else {
        bgImg.removeAttribute("src");
        bgImg.hidden = true;
      }
    }
    applyCardBgStyle(cardEl, bgImg, cardEl.querySelector(".card-bg-scrim"), card.bgStyle, hasCustomBg);

    const nameEl = cardEl.querySelector(".focus-card-name");
    if (nameEl) nameEl.textContent = card.name;
    const fullContent = card.payloadText || card.summary || "";
    const isPureUidDup = card.kind === "uid" && card.uid;
    const sumText = isPureUidDup ? "" : fullContent;
    const uidText = card.uid ? `UID ${card.uid}` : "";
    const sizeBytes = base64ByteLength(card.ndefBase64);
    const extraText = sizeBytes > 0 ? `${sizeBytes} B` : (card.sak ? `SAK ${card.sak}` : "");
    const hasBottom = Boolean(sumText || uidText || extraText);
    const bottomEl = cardEl.querySelector(".focus-card-bottom");
    if (bottomEl) bottomEl.hidden = !hasBottom;
    if (hasBottom) {
      const sumEl = cardEl.querySelector(".focus-card-summary");
      if (sumEl) {
        sumEl.textContent = sumText;
        sumEl.hidden = !sumText;
      }
      const uidEl = cardEl.querySelector(".focus-card-uid");
      if (uidEl) uidEl.textContent = uidText;
      const extraEl = cardEl.querySelector(".focus-card-extra");
      if (extraEl) extraEl.textContent = extraText;
      const metaRowEl = cardEl.querySelector(".focus-card-meta-row");
      if (metaRowEl) metaRowEl.hidden = !uidText && !extraText;
    }
    cardEl.querySelector(".card-wave-badge")?.classList.remove("is-active");
  }

  function renderFocusStage() {
    const card = appState.cards.find((c) => c.id === appState.focusCardId);
    if (!card) return;

    const cardTheme = card.theme || "copper";
    el("focus-stage").dataset.activeTheme = cardTheme;
    // Never overwrite the departing card's face while a horizontal switch animation is in flight
    if (!focusSwitchVisualLock) {
      paintFocusCardSurface(el("focus-card"), card);
    }
    el("focus-caption").textContent = card.name;
    const focusList = getFocusCardList();
    const dotsEl = el("focus-dots");
    if (dotsEl) {
      if (focusList.length > 1 && focusList.length <= 15) {
        dotsEl.innerHTML = focusList.map(c => `<span class="focus-dot${c.id === card.id ? " is-current" : ""}"></span>`).join("");
      } else if (focusList.length > 15) {
        const curIdx = Math.max(1, focusList.findIndex((c) => c.id === card.id) + 1);
        dotsEl.textContent = `${curIdx} / ${focusList.length}`;
      } else {
        dotsEl.innerHTML = "";
      }
    }

    const isHce = card.id === hwState.activeHceId;
    const isRoot = card.id === hwState.activeRootCardId;
    const isRootOnly = Boolean(card.uid && !card.ndefBase64);
    const noRoot = isRootOnly && appState.rootProbedOnce && !appState.rootAvailable;
    const isDesiredThis = appState.desiredEmulation.mode !== "off" && appState.desiredEmulation.cardId === card.id;
    const isPendingRootThis = Boolean(
      appState.desiredEmulation.mode === "root" &&
      appState.desiredEmulation.cardId === card.id &&
      hwState.activeRootCardId !== card.id
    );
    const isTransitionOnThis = Boolean(
      isPendingRootThis ||
      (appState.transition && (
        appState.transition.targetCardId === card.id ||
        appState.transition.animCardId === card.id ||
        isDesiredThis
      ))
    );
    // Never light up top-right green halo inside fullscreen card (top beacon already owns active feedback)
    el("focus-card-wave")?.classList.remove("is-active");

    const beacon = el("focus-beacon");
    if (beacon) {
      let beaconState = "idle";
      let beaconLabel = "轻点开启模拟";
      if (isTransitionOnThis) {
        beaconState = "loading";
        beaconLabel = appState.transition?.label || "正在开启 Root 模拟…";
      } else if (!hwState.nfcEnabled && !appState.transition) {
        beaconState = "disabled";
        beaconLabel = "系统 NFC 未开启";
      } else if (!appState.transition && (isHce || isRoot)) {
        beaconState = "active";
        beaconLabel = "模拟中，轻点停止模拟";
      } else if (noRoot) {
        beaconState = "disabled";
        beaconLabel = "需要 Root 权限才能模拟物理卡号";
      } else {
        beaconState = "idle";
        beaconLabel = isRootOnly ? "待机，轻点开启 Root 模拟" : "待机，轻点开启模拟";
      }
      beacon.dataset.state = beaconState;
      beacon.setAttribute("aria-label", beaconLabel);
      beacon.setAttribute("aria-pressed", String(beaconState === "active"));
      beacon.setAttribute("aria-busy", String(beaconState === "loading"));
      if (beaconState !== "active") beacon.classList.remove("is-tapped");
    }
  }

  function getFocusCardList() {
    const display = getDisplayCards();
    if (display.length > 0 && (!appState.focusCardId || display.some((c) => c.id === appState.focusCardId))) {
      return display;
    }
    return appState.cards;
  }

  function switchFocusCard(delta, dragSnap = null) {
    if (focusSwitchVisualLock) settleInFlightFocusSwitch();
    const focusList = getFocusCardList();
    if (focusList.length < 2 || !appState.focusCardId) return false;
    const curIdx = focusList.findIndex(c => c.id === appState.focusCardId);
    if (curIdx < 0) return false;
    const nextIdx = curIdx + delta;
    if (nextIdx < 0 || nextIdx >= focusList.length) return false;
    const nextCard = focusList[nextIdx];
    if (!nextCard) return false;

    emitHaptic(false);
    const fc = el("focus-card");
    const nb = el("focus-card-neighbor");
    const dir = delta > 0 ? -1 : 1;
    const slotStep = dragSnap?.slotStep || Math.round((fc.getBoundingClientRect().width || 340) + 20);

    // Switching to another card inside fullscreen clears prior inline ownership
    if (appState.inlineCardId && appState.inlineCardId !== nextCard.id) {
      appState.inlineCardId = "";
    }

    // Cancel any residual timers/spring before launching synchronized parallel slide
    if (focusSwitchAnim) { try { focusSwitchAnim.cancel(); } catch (err) { logError("app", err); } focusSwitchAnim = null; }
    if (focusNeighborAnim) { try { focusNeighborAnim.cancel(); } catch (err) { logError("app", err); } focusNeighborAnim = null; }
    if (focusSpringAnim) { try { focusSpringAnim.cancel(); } catch (err) { logError("app", err); } focusSpringAnim = null; }
    if (focusOpenRenderTimer) { clearTimeout(focusOpenRenderTimer); focusOpenRenderTimer = null; }
    const token = ++focusSwitchToken;

    // Prepare arriving neighbor card surface and lock #focus-card face BEFORE emulation state updates
    if (nb && (renderedNeighborId !== nextCard.id || nb.hidden)) {
      paintFocusCardSurface(nb, nextCard);
      renderedNeighborId = nextCard.id;
      nb.hidden = false;
    }
    focusSwitchVisualLock = true;

    const prevCardId = appState.focusCardId;
    // Update target card immediately so rapid successive swipes step cleanly through cards
    appState.focusCardId = nextCard.id;
    hwState.lastApduStatus = "";

    clearPendingRootSwipe();
    // Unified swipe rule: if manually turned off, swiping stays off for ALL cards;
    // if active, swiping auto-enables BOTH non-UID (HCE) and UID (Root) cards uniformly.
    if (!appState.focusAutoEmulate) {
      setDesiredEmulation("off");
      reconcileEmulation(prevCardId);
    } else if (nextCard.ndefBase64) {
      setDesiredEmulation("hce", nextCard.id);
      reconcileEmulation(prevCardId);
    } else if (nextCard.uid && (hwState.nfcEnabled || appState.transition) && (!appState.rootProbedOnce || appState.rootAvailable)) {
      if (hwState.activeHceId) {
        try { bridge?.stopHceEmulation?.(); } catch (err) { logError("app.swipeStopHce", err); }
        hwState.activeHceId = "";
      }
      setDesiredEmulation("root", nextCard.id);
      if (appState.transition) {
        reconcileEmulation(prevCardId);
      } else {
        // Brief 180ms settle (shorter than card slide animation) avoids wasteful su spawn when flicking past
        rootSwipeSettleTimer = setTimeout(() => {
          rootSwipeSettleTimer = 0;
          if (appState.focusCardId === nextCard.id && appState.desiredEmulation.mode === "root" && appState.desiredEmulation.cardId === nextCard.id) {
            reconcileEmulation(prevCardId);
          }
        }, 180);
      }
    } else {
      setDesiredEmulation("off");
      reconcileEmulation(prevCardId);
    }

    const fcStartX = dragSnap ? dragSnap.fcX : 0;
    const fcStartScale = dragSnap ? dragSnap.fcScale : 1;
    const fcStartOp = dragSnap ? dragSnap.fcOp : 1;
    const nbStartX = dragSnap ? dragSnap.nbX : (-dir * slotStep);
    const nbStartScale = dragSnap ? dragSnap.nbScale : 0.94;
    const nbStartOp = dragSnap ? dragSnap.nbOp : 0.72;
    const remainRatio = dragSnap ? Math.max(0.28, 1 - dragSnap.progress) : 1;
    const reducedMotion = rootEl?.dataset?.motion === "off";
    const dur = reducedMotion ? 1 : Math.round(Math.max(160, Math.min(260, 250 * remainRatio)));
    const slideEase = "cubic-bezier(0.22, 1, 0.36, 1)";

    fc.style.transition = "";
    fc.style.willChange = "transform, opacity";
    const outAnim = fc.animate(
      [
        { transform: `translate3d(${fcStartX.toFixed(1)}px,0,0) scale(${fcStartScale.toFixed(4)})`, opacity: fcStartOp },
        { transform: `translate3d(${dir * slotStep}px,0,0) scale(0.94)`, opacity: 0.28 },
      ],
      { duration: dur, easing: slideEase, fill: "forwards" }
    );
    focusSwitchAnim = outAnim;

    let inAnim = null;
    if (nb) {
      nb.style.transition = "";
      nb.style.willChange = "transform, opacity";
      inAnim = nb.animate(
        [
          { transform: `translate3d(${nbStartX.toFixed(1)}px,0,0) scale(${nbStartScale.toFixed(4)})`, opacity: nbStartOp },
          { transform: "translate3d(0,0,0) scale(1)", opacity: 1 },
        ],
        { duration: dur, easing: slideEase, fill: "forwards" }
      );
      focusNeighborAnim = inAnim;
    }

    outAnim.onfinish = () => {
      if (token !== focusSwitchToken || !appState.focusCardId) return;
      // Atomic same-frame handoff: paint settled new card onto #focus-card and hide neighbor simultaneously
      focusSwitchVisualLock = false;
      focusSwitchAnim = null;
      focusNeighborAnim = null;
      try { outAnim.cancel(); } catch (err) { logError("app", err); }
      if (inAnim) { try { inAnim.cancel(); } catch (err) { logError("app", err); } }
      fc.style.transition = "";
      fc.style.transform = "";
      fc.style.opacity = "";
      fc.style.willChange = "";
      renderFocusStage();
      resetNeighborCard();
      syncWalletBadges();
      const flying = [...document.querySelectorAll(".wallet-card")].find(c => c.dataset.cardId === appState.focusCardId);
      document.querySelectorAll(".wallet-card.is-flight-source").forEach(c => c.classList.remove("is-flight-source"));
      flying?.classList.add("is-flight-source");
    };
    return true;
  }

  (() => {
    const stage = el("focus-stage");
    const fc = el("focus-card");
    const nb = el("focus-card-neighbor");
    let pid = null, sx = 0, sy = 0, mode = null, dx = 0, dy = 0, startedOnCard = false;
    let dragSlotStep = 360;
    let lastDragSnap = null;
    let samples = [];

    stage.addEventListener("pointerdown", (e) => {
      if (!appState.focusCardId) return;
      if (e.button && e.button !== 0) return;
      if (e.target.closest(".focus-topbar, button")) return;
      // Cleanly settle any in-flight card switch or spring-back before starting a new gesture
      settleInFlightFocusSwitch();
      fc.style.transition = "";
      pid = e.pointerId;
      sx = e.clientX;
      sy = e.clientY;
      dx = 0; dy = 0; mode = null;
      lastDragSnap = null;
      samples = [{ x: sx, t: e.timeStamp || performance.now() }];
      startedOnCard = Boolean(e.target.closest("#focus-card"));
      if (startedOnCard) fc.classList.add("is-pressing");
    });

    stage.addEventListener("pointermove", (e) => {
      if (e.pointerId !== pid) return;
      dx = e.clientX - sx;
      dy = e.clientY - sy;
      const nowT = e.timeStamp || performance.now();
      samples.push({ x: e.clientX, t: nowT });
      while (samples.length > 2 && nowT - samples[0].t > 100) samples.shift();

      if (!mode) {
        if (Math.hypot(dx, dy) < 10) return;
        fc.classList.remove("is-pressing");
        stage.setPointerCapture?.(e.pointerId);
        mode = Math.abs(dx) >= Math.abs(dy) ? "x" : "y";
        fc.style.transition = "none";
        if (mode === "x") {
          dragSlotStep = Math.round((fc.getBoundingClientRect().width || 340) + 20);
          fc.style.willChange = "transform, opacity";
        }
      }

      if (mode === "x") {
        const focusList = getFocusCardList();
        const curIdx = focusList.findIndex(c => c.id === appState.focusCardId);
        const dragDelta = dx < 0 ? 1 : (dx > 0 ? -1 : 0);
        const neighborCard = dragDelta ? focusList[curIdx + dragDelta] : null;
        const hasNeighbor = Boolean(neighborCard);
        const frame = computeFocusCarouselFrame({
          dx,
          slotStep: dragSlotStep,
          hasNeighbor,
          dragDelta,
        });
        lastDragSnap = frame;

        fc.style.transform = `translate3d(${frame.fcX.toFixed(1)}px,0,0) scale(${frame.fcScale.toFixed(4)})`;
        fc.style.opacity = frame.fcOp.toFixed(3);

        if (nb) {
          if (hasNeighbor) {
            if (renderedNeighborId !== neighborCard.id || nb.hidden) {
              paintFocusCardSurface(nb, neighborCard);
              renderedNeighborId = neighborCard.id;
              nb.hidden = false;
              nb.style.willChange = "transform, opacity";
            }
            nb.style.transform = `translate3d(${frame.nbX.toFixed(1)}px,0,0) scale(${frame.nbScale.toFixed(4)})`;
            nb.style.opacity = frame.nbOp.toFixed(3);
          } else if (!nb.hidden) {
            resetNeighborCard();
          }
        }
      } else if (mode === "y") {
        const moveY = dy > 0 ? dy * 0.72 : dy * 0.22;
        fc.style.transform = `translate3d(0,${moveY}px,0)`;
      }
    });

    const finish = (cancelled, eventTime = performance.now()) => {
      fc.classList.remove("is-pressing");
      const curMode = mode;
      const curDx = dx, curDy = dy;
      const wasCard = startedOnCard;
      const snap = lastDragSnap;
      const trace = samples;
      pid = null; mode = null; startedOnCard = false; lastDragSnap = null; samples = [];

      if (!curMode && !cancelled) {
        if (wasCard || Date.now() - focusOpenedAt > 260) {
          fc.style.transition = "";
          fc.style.transform = "";
          fc.style.opacity = "";
          resetNeighborCard();
          stopAllEmulationAndCloseFocus();
        }
        return;
      }

      if (!cancelled && curMode === "x") {
        let vx = 0;
        if (trace.length >= 2) {
          const newest = trace[trace.length - 1];
          const oldest = trace[0];
          const dt = newest.t - oldest.t;
          if (eventTime - newest.t <= 90 && dt > 0) {
            vx = (newest.x - oldest.x) / dt;
          }
        }
        const hasNeighbor = Boolean(snap && snap.delta !== 0);
        if (shouldCommitFocusSwipe({ dx: curDx, vx, slotStep: dragSlotStep, hasNeighbor })) {
          const switched = switchFocusCard(snap.delta, snap);
          if (switched) return;
        }
      }

      if (!cancelled && curMode === "y" && curDy > 72) {
        const releaseRect = fc.getBoundingClientRect();
        fc.style.transition = "";
        fc.style.transform = "";
        fc.style.opacity = "";
        resetNeighborCard();
        stopAllEmulationAndCloseFocus(releaseRect);
        return;
      }

      // Smooth synchronized spring-back for both #focus-card and (if revealed) #focus-card-neighbor
      const reducedMotion = rootEl?.dataset?.motion === "off";
      const springDur = reducedMotion ? 1 : 220;
      const springEase = "cubic-bezier(0.22, 1, 0.36, 1)";
      const fcStartTransform = curMode === "x" && snap
        ? `translate3d(${snap.fcX.toFixed(1)}px,0,0) scale(${snap.fcScale.toFixed(4)})`
        : (fc.style.transform || "translate3d(0,0,0)");
      const fcStartOp = curMode === "x" && snap ? snap.fcOp : 1;

      fc.style.transition = "";
      fc.style.transform = "";
      fc.style.opacity = "";
      const backAnim = fc.animate(
        [
          { transform: fcStartTransform, opacity: fcStartOp },
          { transform: "translate3d(0,0,0) scale(1)", opacity: 1 },
        ],
        { duration: springDur, easing: springEase, fill: "none" }
      );
      focusSpringAnim = backAnim;

      let nbBackAnim = null;
      if (nb && !nb.hidden && curMode === "x" && snap && snap.delta !== 0) {
        nbBackAnim = nb.animate(
          [
            { transform: `translate3d(${snap.nbX.toFixed(1)}px,0,0) scale(${snap.nbScale.toFixed(4)})`, opacity: snap.nbOp },
            { transform: `translate3d(${snap.delta * snap.slotStep}px,0,0) scale(0.94)`, opacity: 0 },
          ],
          { duration: springDur, easing: springEase, fill: "forwards" }
        );
        focusNeighborAnim = nbBackAnim;
      } else {
        resetNeighborCard();
      }

      backAnim.onfinish = backAnim.oncancel = () => {
        if (focusSpringAnim === backAnim) focusSpringAnim = null;
        if (nbBackAnim && focusNeighborAnim === nbBackAnim) {
          focusNeighborAnim = null;
          try { nbBackAnim.cancel(); } catch (err) { logError("app", err); }
        }
        fc.style.transition = "";
        fc.style.transform = "";
        fc.style.opacity = "";
        fc.style.willChange = "";
        if (!focusSwitchVisualLock) resetNeighborCard();
      };
    };

    stage.addEventListener("pointerup", (e) => { if (e.pointerId === pid) finish(false, e.timeStamp || performance.now()); });
    stage.addEventListener("pointercancel", (e) => { if (e.pointerId === pid) finish(true, e.timeStamp || performance.now()); });
  })();

  function toggleFocusBeacon() {
    const card = appState.cards.find((c) => c.id === appState.focusCardId);
    if (!card) return;
    if (!hwState.nfcEnabled && !appState.transition) {
      showToast("请先开启系统 NFC", true);
      return;
    }
    const isDesiredThis = appState.desiredEmulation.mode !== "off" && appState.desiredEmulation.cardId === card.id;
    const isSettledActive = !appState.transition && (card.id === hwState.activeHceId || card.id === hwState.activeRootCardId);
    if (isDesiredThis || isSettledActive) {
      hwState.lastApduStatus = "";
      if (appState.inlineCardId === card.id) appState.inlineCardId = "";
      appState.focusAutoEmulate = false;
      emitHaptic(false);
      setDesiredEmulation("off");
      reconcileEmulation(card.id);
      return;
    }
    if (card.ndefBase64) {
      hwState.lastApduStatus = "";
      appState.focusAutoEmulate = true;
      emitHaptic(false);
      setDesiredEmulation("hce", card.id);
      reconcileEmulation();
      return;
    }
    if (card.uid) {
      if (appState.rootProbedOnce && !appState.rootAvailable) {
        showToast("需要 Root 权限才能模拟物理卡号", true);
        return;
      }
      hwState.lastApduStatus = "";
      appState.focusAutoEmulate = true;
      emitHaptic(false);
      setDesiredEmulation("root", card.id);
      reconcileEmulation();
    }
  }

  el("focus-beacon")?.addEventListener("click", toggleFocusBeacon);

  el("focus-close-btn")?.addEventListener("click", () => { stopAllEmulationAndCloseFocus(); });

  return {
    clearPendingRootSwipe,
    getDesiredCard,
    hasHardwareRootActive,
    syncDesiredFromHardware,
    isTransitionAlignedWithDesired,
    setDesiredEmulation,
    paintAdapter,
    reconcileEmulation,
    settleTransition,
    changeUid,
    applyCustomRootRf,
    stopEmulationOnly,
    toggleInlineEmulation,
    cancelFocusAnimations,
    startEmulatingCard,
    stopAllEmulationAndCloseFocus,
    renderFocusStage,
    getFocusCardList,
    switchFocusCard,
    toggleFocusBeacon,
  };
}
