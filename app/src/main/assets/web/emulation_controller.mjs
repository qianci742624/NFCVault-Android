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
  let focusSwitchToken = 0;
  let focusSpringTimer = null;

  let focusOpenedAt = 0;
  // Decoupled target-state convergence: UI interactions NEVER block on Root HAL restarts.
  let rootSwipeSettleTimer = 0;

  function clearPendingRootSwipe() {
    if (rootSwipeSettleTimer) {
      clearTimeout(rootSwipeSettleTimer);
      rootSwipeSettleTimer = 0;
    }
  }

  function getDesiredCard() {
    return appState.desiredEmulation.cardId ? (appState.cards.find((c) => c.id === appState.desiredEmulation.cardId) || null) : null;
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
    return desired.mode === "root" && desired.cardId === op.targetCardId;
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
      if (curRootId === dCard.id && rootActive) {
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

  function cancelFocusAnimations() {
    focusSwitchToken += 1;
    if (focusSwitchAnim) {
      try { focusSwitchAnim.cancel(); } catch (err) { logError("app", err); }
      focusSwitchAnim = null;
    }
    if (focusOpenRenderTimer) {
      clearTimeout(focusOpenRenderTimer);
      focusOpenRenderTimer = null;
    }
    if (focusSpringTimer) {
      clearTimeout(focusSpringTimer);
      focusSpringTimer = null;
    }
    const fc = el("focus-card");
    if (fc) {
      fc.classList.remove("is-pressing");
      fc.style.transition = "";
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

  function renderFocusStage() {
    const card = appState.cards.find((c) => c.id === appState.focusCardId);
    if (!card) return;

    const focusCardEl = el("focus-card");
    const cardTheme = card.theme || "copper";
    applyCardThemeVisual(focusCardEl, cardTheme);
    const cardPat = normalizeCardPattern(card.pattern);
    focusCardEl.dataset.cardPattern = cardPat;
    const focusGlyph = el("focus-card-glyph");
    if (focusGlyph) {
      if (cardPat === "glyph" && !card.bgImage) {
        focusGlyph.src = getGlyphBitmapUrl(resolveCardGlyph(card), cardTheme, false);
        focusGlyph.hidden = false;
      } else {
        focusGlyph.removeAttribute("src");
        focusGlyph.hidden = true;
      }
    }
    el("focus-stage").dataset.activeTheme = cardTheme;

    const hasCustomBg = Boolean(card.bgImage);
    focusCardEl.classList.toggle("has-custom-bg", hasCustomBg);
    const bgImg = el("focus-card-bg");
    if (hasCustomBg) {
      bgImg.src = bgUrlFor(card.bgImage);
      bgImg.hidden = false;
    } else {
      bgImg.removeAttribute("src");
      bgImg.hidden = true;
    }
    applyCardBgStyle(focusCardEl, bgImg, focusCardEl.querySelector(".card-bg-scrim"), card.bgStyle, hasCustomBg);

    el("focus-card-name").textContent = card.name;
    const fullContent = card.payloadText || card.summary || "";
    const isPureUidDup = card.kind === "uid" && card.uid;
    const sumText = isPureUidDup ? "" : fullContent;
    const uidText = card.uid ? `UID ${card.uid}` : "";
    const sizeBytes = base64ByteLength(card.ndefBase64);
    const extraText = sizeBytes > 0 ? `${sizeBytes} B` : (card.sak ? `SAK ${card.sak}` : "");
    const hasBottom = Boolean(sumText || uidText || extraText);
    el("focus-card-bottom").hidden = !hasBottom;
    if (hasBottom) {
      const sumEl = el("focus-card-summary");
      sumEl.textContent = sumText;
      sumEl.hidden = !sumText;
      el("focus-card-uid").textContent = uidText;
      el("focus-card-extra").textContent = extraText;
      el("focus-card-meta-row").hidden = !uidText && !extraText;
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

  function switchFocusCard(delta) {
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
    const dir = delta > 0 ? -1 : 1;

    // Switching to another card inside fullscreen clears prior inline ownership
    if (appState.inlineCardId && appState.inlineCardId !== nextCard.id) {
      appState.inlineCardId = "";
    }

    // Cancel any in-flight swipe/spring animation before starting a new card switch
    const startTransform = fc.style.transform || "translate3d(0,0,0)";
    if (focusSwitchAnim) { try { focusSwitchAnim.cancel(); } catch (err) { logError("app", err); } focusSwitchAnim = null; }
    if (focusSpringTimer) { clearTimeout(focusSpringTimer); focusSpringTimer = null; }
    if (focusOpenRenderTimer) { clearTimeout(focusOpenRenderTimer); focusOpenRenderTimer = null; }
    const token = ++focusSwitchToken;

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

    const outAnim = fc.animate(
      [{ transform: startTransform, opacity: 1 },
       { transform: `translate3d(${dir * 72}px,0,0)`, opacity: 0 }],
      { duration: 100, easing: "cubic-bezier(0.4, 0, 1, 1)" }
    );
    focusSwitchAnim = outAnim;
    outAnim.onfinish = () => {
      if (token !== focusSwitchToken || !appState.focusCardId) return;
      fc.style.transition = "";
      fc.style.transform = "";
      renderFocusStage();
      syncWalletBadges();
      const flying = [...document.querySelectorAll(".wallet-card")].find(c => c.dataset.cardId === appState.focusCardId);
      document.querySelectorAll(".wallet-card.is-flight-source").forEach(c => c.classList.remove("is-flight-source"));
      flying?.classList.add("is-flight-source");
      const inAnim = fc.animate(
        [{ transform: `translate3d(${-dir * 72}px,0,0)`, opacity: 0 },
         { transform: "translate3d(0,0,0)", opacity: 1 }],
        { duration: 190, easing: "cubic-bezier(0.2, 0, 0, 1)" }
      );
      focusSwitchAnim = inAnim;
      inAnim.onfinish = inAnim.oncancel = () => {
        if (focusSwitchAnim === inAnim) focusSwitchAnim = null;
      };
    };
    return true;
  }

  (() => {
    const stage = el("focus-stage");
    const fc = el("focus-card");
    let pid = null, sx = 0, sy = 0, mode = null, dx = 0, dy = 0, startedOnCard = false;

    stage.addEventListener("pointerdown", (e) => {
      if (!appState.focusCardId) return;
      if (e.button && e.button !== 0) return;
      if (e.target.closest(".focus-topbar, button")) return;
      if (focusSpringTimer) { clearTimeout(focusSpringTimer); focusSpringTimer = null; }
      fc.style.transition = "";
      pid = e.pointerId;
      sx = e.clientX;
      sy = e.clientY;
      dx = 0; dy = 0; mode = null;
      startedOnCard = Boolean(e.target.closest("#focus-card"));
      if (startedOnCard) fc.classList.add("is-pressing");
    });

    stage.addEventListener("pointermove", (e) => {
      if (e.pointerId !== pid) return;
      dx = e.clientX - sx;
      dy = e.clientY - sy;
      if (!mode) {
        if (Math.hypot(dx, dy) < 10) return;
        fc.classList.remove("is-pressing");
        stage.setPointerCapture?.(e.pointerId);
        mode = Math.abs(dx) >= Math.abs(dy) ? "x" : "y";
        fc.style.transition = "none";
      }
      if (mode === "x") {
        const focusList = getFocusCardList();
        const curIdx = focusList.findIndex(c => c.id === appState.focusCardId);
        const atEdge = (dx > 0 && curIdx <= 0) || (dx < 0 && curIdx >= focusList.length - 1);
        const moveX = atEdge ? dx * 0.26 : dx * 0.86;
        fc.style.transform = `translate3d(${moveX}px,0,0)`;
      } else if (mode === "y") {
        const moveY = dy > 0 ? dy * 0.72 : dy * 0.22;
        fc.style.transform = `translate3d(0,${moveY}px,0)`;
      }
    });

    const finish = (cancelled) => {
      fc.classList.remove("is-pressing");
      const curMode = mode;
      const curDx = dx, curDy = dy;
      const wasCard = startedOnCard;
      pid = null; mode = null; startedOnCard = false;
      if (!curMode && !cancelled) {
        if (wasCard || Date.now() - focusOpenedAt > 260) {
          fc.style.transition = "";
          fc.style.transform = "";
          stopAllEmulationAndCloseFocus();
        }
        return;
      }
      if (!cancelled && curMode === "x" && Math.abs(curDx) > 48) {
        const switched = switchFocusCard(curDx < 0 ? 1 : -1);
        if (switched) { fc.style.transition = ""; return; }
      }
      if (!cancelled && curMode === "y" && curDy > 72) {
        const releaseRect = fc.getBoundingClientRect();
        fc.style.transition = "";
        fc.style.transform = "";
        stopAllEmulationAndCloseFocus(releaseRect);
        return;
      }
      fc.style.transition = "transform 220ms cubic-bezier(0.2, 0, 0, 1)";
      fc.style.transform = "translate3d(0,0,0)";
      if (focusSpringTimer) clearTimeout(focusSpringTimer);
      focusSpringTimer = setTimeout(() => {
        focusSpringTimer = null;
        fc.style.transition = "";
        fc.style.transform = "";
      }, 230);
    };

    stage.addEventListener("pointerup", (e) => { if (e.pointerId === pid) finish(false); });
    stage.addEventListener("pointercancel", (e) => { if (e.pointerId === pid) finish(true); });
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
