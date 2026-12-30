/**
 * wallet_controller.mjs — Wallet Stack Renderer, Drag-to-Reorder, Pull-Down Fan-Out & Search/Filter.
 * Unidirectional DAG Level 2.
 */
import { computeNearestSlotIndex } from "./layouts.mjs";
import { syncWalletEmulationBadges } from "./wallet.mjs";
import { hwState } from "./nfc.mjs";
import { logError } from "./storage.mjs";
import {
  applyCardBgStyle,
  applyCardThemeVisual,
  base64ByteLength,
  bgUrlFor,
  createWaveSvg,
  getGlyphBitmapUrl,
  normalizeCardPattern,
  resolveCardGlyph,
} from "./app_state.mjs";

export function createWalletController(ctx) {
  const {
    el,
    rootEl,
    appState,
    task,
    panel,
    walletLayouts,
    commitCards,
    emitHaptic,
    isGlobalInfoHidden,
    renderWriteSources,
    renderFocusStage,
    toggleInlineEmulation,
    startEmulatingCard,
    stopAllEmulationAndCloseFocus,
    openCardMenu,
    closeCardMenu,
  } = ctx;

  function syncWalletBadges() {
    const transitioningCards = [];
    const seen = new Set();
    const addTrans = (id, mode) => {
      if (id && !seen.has(id)) {
        seen.add(id);
        transitioningCards.push({ id, mode });
      }
    };
    if (appState.transition) {
      const primaryId = appState.transition.animCardId || appState.transition.targetCardId || "";
      if (primaryId) {
        const primaryMode = appState.transition.isRestore
          ? "restoring"
          : (appState.desiredEmulation.mode === "root" && appState.desiredEmulation.cardId === primaryId ? "starting" : "restoring");
        addTrans(primaryId, primaryMode);
      }
      if (appState.desiredEmulation.mode !== "off" && appState.desiredEmulation.cardId) {
        addTrans(appState.desiredEmulation.cardId, "starting");
      }
    }
    syncWalletEmulationBadges(appState.cards, {
      inlineCardId: appState.inlineCardId,
      focusCardId: appState.focusCardId,
      transitioningCards,
    });
  }

  function getDisplayCards() {
    const mode = appState.userSettings.sortMode || "manual";
    const q = appState.walletSearchQuery.trim().toLowerCase();
    const f = appState.walletFilterMode || "all";
    const arr = appState.cards.filter((c) => {
      if (f === "pinned" && !c.pinned) return false;
      if (f === "ndef" && !c.ndefBase64) return false;
      if (f === "uid" && !c.uid) return false;
      if (f.startsWith("group:")) {
        const targetGrp = f.slice(6);
        if (String(c.group || "").trim() !== targetGrp) return false;
      }
      if (q) {
        const hay = `${c.name || ""} ${c.group || ""} ${c.summary || ""} ${c.payloadText || ""} ${c.uid || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    arr.sort((a, b) => {
      const pa = a.pinned ? 1 : 0;
      const pb = b.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
      if (mode === "frequent") {
        const diff = (Number(b.useCount) || 0) - (Number(a.useCount) || 0);
        if (diff !== 0) return diff;
        return (Number(b.lastUsedAt) || 0) - (Number(a.lastUsedAt) || 0);
      }
      if (mode === "recent") {
        return (Number(b.lastUsedAt) || 0) - (Number(a.lastUsedAt) || 0);
      }
      return 0;
    });
    return arr;
  }

  function getScrollContainer() {
    const pane = document.querySelector(".pane-primary");
    if (pane && pane.scrollHeight > pane.clientHeight + 4) return pane;
    return document.scrollingElement || document.documentElement;
  }

  const boundStackCards = new WeakSet();
  const boundSimpleGestureEls = new WeakSet();
  let anyCardArmed = false;
  let clearPullBeforeDrag = () => {};

  function bindStackCardGestures(cardEl, cardIndex, card, visibleCards = appState.cards) {
    if (!cardEl || boundStackCards.has(cardEl)) return;
    boundStackCards.add(cardEl);
    let holdTimer = null;
    let pressTimer = null;
    let cardTouchGuardBound = false;
    let armed = false;
    let dragging = false;
    let cancelledByScroll = false;
    let startX = 0;
    let startY = 0;
    let startScrollTop = 0;
    let activePointerId = null;

    let stackEl = null;
    let siblingEls = [];
    let slots = [];
    let targetIndex = cardIndex;

    const onArmedTouchMove = (e) => {
      if (armed || dragging) {
        e.preventDefault();
      }
    };

    const setCardTouchGuard = (on) => {
      if (on === cardTouchGuardBound) return;
      cardTouchGuardBound = on;
      if (on) {
        cardEl.addEventListener("touchmove", onArmedTouchMove, { passive: false });
      } else {
        cardEl.removeEventListener("touchmove", onArmedTouchMove);
      }
    };

    const clearTimers = () => {
      if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
      if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    };

    const beginDrag = (e) => {
      if (appState.cards.length < 2) return;
      clearPullBeforeDrag();
      walletLayouts.finish();
      dragging = true;
      stackEl = el("wallet-stack");
      siblingEls = [...stackEl.querySelectorAll(".wallet-card")];
      slots = siblingEls.map((elItem) => ({ x: elItem.offsetLeft, y: elItem.offsetTop }));
      targetIndex = cardIndex;
      startScrollTop = getScrollContainer().scrollTop;

      cardEl.classList.remove("is-pressing", "is-armed");
      cardEl.classList.add("is-dragging");
      stackEl.classList.add("is-dragging-active");
      try { cardEl.setPointerCapture(e.pointerId); } catch (err) { logError("app", err); }
    };

    const updateDrag = (e) => {
      const scroller = getScrollContainer();
      const vh = window.innerHeight;
      if (e.clientY < 96) scroller.scrollTop = Math.max(0, scroller.scrollTop - 8);
      else if (e.clientY > vh - 96) scroller.scrollTop = scroller.scrollTop + 8;

      const scrollDelta = scroller.scrollTop - startScrollTop;
      const dy = (e.clientY - startY) + scrollDelta;
      const dx = rootEl.dataset.layout === "grid" ? (e.clientX - startX) : 0;
      cardEl.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;

      let nextIdx = computeNearestSlotIndex(slots, cardIndex, dx, dy);
      // Keep pinned and unpinned cards inside their own partition during drag so drop never bounces back.
      const isCardPinned = Boolean(visibleCards[cardIndex]?.pinned);
      let pinnedCount = 0;
      while (pinnedCount < visibleCards.length && visibleCards[pinnedCount]?.pinned) pinnedCount += 1;
      if (isCardPinned && pinnedCount > 0) {
        nextIdx = Math.min(nextIdx, pinnedCount - 1);
      } else if (!isCardPinned && pinnedCount < visibleCards.length) {
        nextIdx = Math.max(nextIdx, pinnedCount);
      }
      if (nextIdx === targetIndex) return;
      targetIndex = nextIdx;
      siblingEls.forEach((sib, idx) => {
        if (idx === cardIndex) return;
        const to = idx > cardIndex && idx <= nextIdx ? idx - 1
          : idx < cardIndex && idx >= nextIdx ? idx + 1
          : idx;
        sib.style.transform = to === idx
          ? ""
          : `translate3d(${slots[to].x - slots[idx].x}px, ${slots[to].y - slots[idx].y}px, 0)`;
      });
    };

    const finishDrag = (commit) => {
      clearTimers();
      setCardTouchGuard(false);
      anyCardArmed = false;
      if (stackEl) stackEl.classList.remove("is-dragging-active");
      cardEl.classList.remove("is-dragging");
      for (const sib of siblingEls) sib.style.transform = "";
      if (commit && targetIndex !== cardIndex && Boolean(visibleCards[cardIndex]?.pinned) === Boolean(visibleCards[targetIndex]?.pinned)) {
        const visibleIds = visibleCards.map((c) => c.id);
        commitCards((draft) => {
          const slotPositions = [];
          for (let i = 0; i < draft.length; i++) {
            if (visibleIds.includes(draft[i].id)) slotPositions.push(i);
          }
          const reorderedVisible = visibleIds
            .map((id) => draft.find((x) => x.id === id))
            .filter(Boolean);
          if (reorderedVisible.length !== slotPositions.length || cardIndex >= reorderedVisible.length || targetIndex >= reorderedVisible.length) {
            return draft;
          }
          const [moved] = reorderedVisible.splice(cardIndex, 1);
          reorderedVisible.splice(targetIndex, 0, moved);
          for (let k = 0; k < slotPositions.length; k++) {
            draft[slotPositions[k]] = reorderedVisible[k];
          }
          return draft;
        }, { errorMsg: "排序保存失败，已恢复原顺序" });
      }
      dragging = false;
      armed = false;
      renderWallet();
      renderWriteSources();
    };

    cardEl.addEventListener("pointerdown", (e) => {
      if (e.button && e.button !== 0) return;
      if (e.target.closest(".quick-emulate-btn")) return;
      clearTimers();
      activePointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      armed = false;
      dragging = false;
      cancelledByScroll = false;

      pressTimer = setTimeout(() => {
        pressTimer = null;
        if (activePointerId !== null && !cancelledByScroll && !armed && !dragging) {
          cardEl.classList.add("is-pressing");
        }
      }, 75);
      holdTimer = setTimeout(() => {
        holdTimer = null;
        if (activePointerId === null || cancelledByScroll) return;
        armed = true;
        anyCardArmed = true;
        setCardTouchGuard(true);
        cardEl.classList.remove("is-pressing");
        cardEl.classList.add("is-armed");
        try { cardEl.setPointerCapture(activePointerId); } catch (err) { logError("app", err); }
        emitHaptic(true);
        openCardMenu(card.id, startX, startY);
      }, 340);
    });

    cardEl.addEventListener("pointermove", (e) => {
      if (e.pointerId !== activePointerId) return;
      const dx = Math.abs(e.clientX - startX);
      const dy = Math.abs(e.clientY - startY);

      if (dragging) { e.preventDefault(); updateDrag(e); return; }
      if (armed) {
        const isGrid = walletLayouts.getMode() === "grid";
        const movedEnough = isGrid ? Math.hypot(dx, dy) > 10 : dy > 10;
        const canReorder = (appState.userSettings.sortMode || "manual") === "manual" && visibleCards.length >= 2;
        if (movedEnough && canReorder) {
          closeCardMenu();
          e.preventDefault();
          beginDrag(e);
          updateDrag(e);
        }
        return;
      }
      if (dx > 6 || dy > 6) {
        cancelledByScroll = true;
        clearTimers();
        cardEl.classList.remove("is-pressing");
      }
    });

    cardEl.addEventListener("pointerup", (e) => {
      if (e.pointerId !== activePointerId) return;
      activePointerId = null;
      clearTimers();
      setCardTouchGuard(false);
      cardEl.classList.remove("is-pressing", "is-armed");

      if (dragging) { finishDrag(true); return; }
      if (armed) {
        armed = false;
        anyCardArmed = false;
        return;
      }

      if (!cancelledByScroll) {
        if (appState.focusCardId === card.id) {
          stopAllEmulationAndCloseFocus();
        } else {
          startEmulatingCard(card);
        }
      }
    });

    cardEl.addEventListener("pointercancel", (e) => {
      if (e.pointerId !== activePointerId) return;
      activePointerId = null;
      clearTimers();
      setCardTouchGuard(false);
      cardEl.classList.remove("is-pressing", "is-armed");
      if (dragging) { finishDrag(false); return; }
      if (armed) closeCardMenu();
      armed = false;
      anyCardArmed = false;
    });
  }

  function bindSimpleGestures(element, onTap, onLongPress) {
    if (!element || boundSimpleGestureEls.has(element)) return;
    boundSimpleGestureEls.add(element);
    let timer = null;
    let longPressed = false;
    let moved = false;
    let startX = 0;
    let startY = 0;

    const clear = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      element.classList.remove("is-pressing");
    };

    element.addEventListener("pointerdown", (e) => {
      if (e.button && e.button !== 0) return;
      longPressed = false;
      moved = false;
      startX = e.clientX;
      startY = e.clientY;
      element.classList.add("is-pressing");
      timer = setTimeout(() => {
        longPressed = true;
        timer = null;
        element.classList.remove("is-pressing");
        emitHaptic(true);
        onLongPress?.();
      }, 430);
    });

    element.addEventListener("pointermove", (e) => {
      if (Math.abs(e.clientX - startX) > 10 || Math.abs(e.clientY - startY) > 10) {
        moved = true;
        clear();
      }
    });

    element.addEventListener("pointerup", () => {
      const wasLong = longPressed;
      const wasMoved = moved;
      clear();
      if (!wasLong && !wasMoved) onTap?.();
    });

    element.addEventListener("pointercancel", clear);
  }

  function renderWallet() {
    anyCardArmed = false;
    el("card-count").textContent = `${appState.cards.length} 张`;
    el("empty-state").hidden = appState.cards.length > 0 || appState.cardsReadOnly;
    if (appState.cardsReadOnly) {
      el("wallet-tip").hidden = false;
      el("wallet-tip").textContent = "卡库数据读取异常，已进入只读保护并停止写入与自动备份（原始数据已保留，未被覆盖）";
    } else {
      el("wallet-tip").hidden = true;
      el("wallet-tip").textContent = "";
    }
    const stack = el("wallet-stack");
    stack.replaceChildren();

    renderWalletFilterChips();
    syncWalletSearchUi();
    const displayCards = getDisplayCards();
    displayCards.forEach((card, idx) => {
      try {
      const isHce = card.id === hwState.activeHceId;
      const isRoot = card.id === hwState.activeRootCardId;
      const hasCustomBg = Boolean(card.bgImage);

      const item = document.createElement("div");
      item.className = "wallet-card" + (hasCustomBg ? " has-custom-bg" : "");
      item.setAttribute("role", "button");
      item.setAttribute("tabindex", "0");
      item.dataset.cardId = card.id;
      const rawTheme = card.theme || "copper";
      applyCardThemeVisual(item, rawTheme);
      const above = stack.lastElementChild;
      if (above?.dataset.cardTheme === item.dataset.cardTheme && !above.classList.contains("same-tone")) {
        item.classList.add("same-tone");
      }
      const cardPat = normalizeCardPattern(card.pattern);
      item.dataset.cardPattern = cardPat;
      if (cardPat === "glyph" && !hasCustomBg) {
        try {
          const glyphSrc = getGlyphBitmapUrl(resolveCardGlyph(card), rawTheme, item.classList.contains("same-tone"));
          if (glyphSrc) {
            const glyphImg = document.createElement("img");
            glyphImg.className = "card-pattern-glyph";
            glyphImg.alt = "";
            glyphImg.draggable = false;
            glyphImg.setAttribute("aria-hidden", "true");
            glyphImg.src = glyphSrc;
            item.append(glyphImg);
          }
        } catch (glyphErr) {
          logError("wallet.glyph", glyphErr);
        }
      }
      item.style.zIndex = String(idx + 1);

      if (hasCustomBg) {
        const img = document.createElement("img");
        img.className = "card-bg-img";
        img.src = bgUrlFor(card.bgImage);
        img.alt = "";
        img.draggable = false;
        const scrim = document.createElement("div");
        scrim.className = "card-bg-scrim";
        scrim.setAttribute("aria-hidden", "true");
        item.append(img, scrim);
        applyCardBgStyle(item, img, scrim, card.bgStyle, true);
      }

      const top = document.createElement("div");
      top.className = "wallet-card-top";

      const nameEl = document.createElement("div");
      nameEl.className = "wallet-card-name";
      if (card.pinned) {
        const pin = document.createElement("span");
        pin.className = "card-pin-mark";
        pin.textContent = "★";
        pin.setAttribute("aria-hidden", "true");
        nameEl.append(pin, document.createTextNode(card.name));
      } else {
        nameEl.textContent = card.name;
      }

      const right = document.createElement("div");
      right.className = "wallet-card-right";


      if (card.ndefBase64 || card.uid) {
        const quickBtn = document.createElement("button");
        quickBtn.type = "button";
        quickBtn.className = "quick-emulate-btn" + (isHce || isRoot ? " is-active" : "");
        quickBtn.setAttribute("aria-label", isHce || isRoot ? "停止快捷模拟" : "快捷模拟");
        quickBtn.setAttribute("aria-pressed", String(isHce || isRoot));
        quickBtn.append(createWaveSvg());
        quickBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
        quickBtn.addEventListener("pointerup", (e) => e.stopPropagation());
        quickBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          toggleInlineEmulation(card);
        });
        right.append(quickBtn);
      } else {
        const badge = document.createElement("span");
        badge.className = "card-wave-badge" + (isHce || isRoot ? " is-active" : "");
        badge.setAttribute("aria-hidden", "true");
        badge.append(createWaveSvg());
        right.append(badge);
      }

      const compactLine = card.kind === "uid"
        ? (card.uid ? `UID ${card.uid}` : "")
        : (card.summary || card.payloadText || (card.uid ? `UID ${card.uid}` : ""));
      const typeEl = document.createElement("span");
      typeEl.className = "layout-kind";
      typeEl.hidden = !compactLine;
      typeEl.textContent = compactLine;
      top.append(nameEl, typeEl, right);
      item.append(top);

      {
        const fullContent = card.payloadText || card.summary || "";
        const isPureUidDup = card.kind === "uid" && card.uid;
        const sumText = isPureUidDup ? "" : fullContent;
        const uidText = card.uid ? `UID ${card.uid}` : "";
        const sizeBytes = base64ByteLength(card.ndefBase64);
        const extraText = sizeBytes > 0 ? `${sizeBytes} B` : (card.sak ? `SAK ${card.sak}` : "");
        if (sumText || uidText || extraText) {
          const bottom = document.createElement("div");
          bottom.className = "wallet-card-bottom";
          if (sumText) {
            const sum = document.createElement("div");
            sum.className = "wallet-card-summary";
            sum.textContent = sumText;
            bottom.append(sum);
          }
          if (uidText || extraText) {
            const metaRow = document.createElement("div");
            metaRow.className = "wallet-card-meta-row";
            const uidEl = document.createElement("span");
            uidEl.className = "wallet-card-uid";
            uidEl.textContent = uidText;
            const extraEl = document.createElement("span");
            extraEl.className = "wallet-card-extra";
            extraEl.textContent = extraText;
            metaRow.append(uidEl, extraEl);
            bottom.append(metaRow);
          }
          item.append(bottom);
        }
      }

      bindStackCardGestures(item, idx, card, displayCards);
      stack.append(item);
      } catch (cardErr) {
        logError(`wallet.renderCard.${card?.id || idx}`, cardErr);
      }
    });

    if (appState.focusCardId) renderFocusStage();
  }

  // ---------------------------------------------------------------------------
  // Elastic pull-down card-stack fan-out (bounded gap expansion + spring back, zero overhead off-top)
  (() => {
    const pane = document.querySelector(".pane-primary");
    if (!pane) return;
    let startX = 0;
    let startY = 0;
    let pulling = false;
    let pullMoveBound = false;
    let scroller = null;
    let targets = [];
    let settling = [];
    let settleTimer = null;

    const release = (items) => {
      for (const { node } of items) {
        node.style.transition = "";
        node.style.transform = "";
        node.style.willChange = "";
      }
    };

    const clearSettle = () => {
      clearTimeout(settleTimer);
      settleTimer = null;
      release(settling);
      settling = [];
    };

    const resetPull = (animate) => {
      clearSettle();
      if (animate && targets.length && rootEl.dataset.motion !== "off") {
        settling = targets;
        for (const { node } of settling) {
          node.style.transition = "transform 420ms cubic-bezier(0.22, 1, 0.36, 1)";
          node.style.transform = "translate3d(0, 0, 0)";
        }
        settleTimer = setTimeout(clearSettle, 440);
      } else {
        release(targets);
      }
      targets = [];
      pulling = false;
    };

    const detachPullMove = () => {
      if (!pullMoveBound) return;
      pullMoveBound = false;
      pane.removeEventListener("touchmove", onPullTouchMove);
    };

    const onPullTouchMove = (e) => {
      if (e.touches.length !== 1) {
        if (pulling) resetPull(false);
        detachPullMove();
        return;
      }
      const stack = el("wallet-stack");
      if (!stack || anyCardArmed || stack.classList.contains("is-dragging-active") || appState.cardMenuOpen) {
        if (pulling) resetPull(false);
        detachPullMove();
        return;
      }
      const dx = e.touches[0].clientX - startX;
      const dy = e.touches[0].clientY - startY;
      if (!pulling) {
        if ((Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) || dy < -4) {
          detachPullMove();
          return;
        }
        if (dy <= 8) return;
        if (!scroller || scroller.scrollTop > 1) {
          detachPullMove();
          return;
        }
        if (!stack.childElementCount) {
          detachPullMove();
          return;
        }
        clearSettle();
        // The stack carries the tail. Offset only its first seven cards relative to it.
        const shift = i => 6 + 15 * (i <= 6 ? i : 6 + (i - 6) * 0.35);
        const last = Math.min(7, stack.childElementCount - 1);
        const tail = shift(last);
        targets = [{ node: stack, distance: tail }];
        for (let i = 0; i < last; i++) {
          targets.push({ node: stack.children[i], distance: shift(i) - tail });
        }
        for (const { node } of targets) {
          node.style.willChange = "transform";
          node.style.transition = "none";
        }
        pulling = true;
      }
      if (dy > 0 && e.cancelable) e.preventDefault();
      const ratio = 1 - Math.exp(-Math.max(0, dy - 8) / 155);
      for (const { node, distance } of targets) {
        node.style.transform = `translate3d(0, ${(distance * ratio).toFixed(1)}px, 0)`;
      }
    };

    const attachPullMove = () => {
      if (pullMoveBound) return;
      pullMoveBound = true;
      pane.addEventListener("touchmove", onPullTouchMove, { passive: false });
    };

    clearPullBeforeDrag = () => {
      detachPullMove();
      resetPull(false);
    };

    pane.addEventListener("touchstart", (e) => {
      detachPullMove();
      if (pulling) resetPull(false);
      if (rootEl.dataset.layout && rootEl.dataset.layout !== "stack") return;
      if (e.touches.length !== 1) return;
      if (appState.focusCardId || appState.cardMenuOpen || appState.editSheetOpen || appState.bgEditorOpen || appState.settingsSheetOpen || panel.open || task.open) {
        return;
      }
      if (anyCardArmed || el("wallet-stack")?.classList.contains("is-dragging-active")) return;
      scroller = getScrollContainer();
      if (scroller.scrollTop > 1) return;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      attachPullMove();
    }, { passive: true });

    const endPull = (animate) => {
      detachPullMove();
      if (pulling) resetPull(animate);
    };

    pane.addEventListener("touchend", () => endPull(true), { passive: true });
    pane.addEventListener("touchcancel", () => endPull(false), { passive: true });
  })();

  function getDistinctCardGroups() {
    const seen = new Set();
    const out = [];
    for (const c of appState.cards) {
      const g = String(c?.group || "").trim();
      if (g && !seen.has(g)) {
        seen.add(g);
        out.push(g);
      }
    }
    return out;
  }

  function renderWalletFilterChips() {
    const container = el("wallet-filter-chips");
    if (!container) return;
    const groups = getDistinctCardGroups();
    for (const old of container.querySelectorAll("button[data-wfilter^='group:']")) {
      old.remove();
    }
    if (appState.walletFilterMode.startsWith("group:") && !groups.includes(appState.walletFilterMode.slice(6))) {
      appState.walletFilterMode = "all";
    }
    for (const g of groups) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "uri-chip";
      chip.dataset.wfilter = `group:${g}`;
      chip.textContent = `#${g}`;
      container.append(chip);
    }
    for (const b of container.querySelectorAll("button[data-wfilter]")) {
      const on = b.dataset.wfilter === appState.walletFilterMode;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
  }

  function syncWalletSearchUi() {
    const bar = el("wallet-filter-bar");
    const btn = el("wallet-search-toggle");
    const hasFilter = Boolean(appState.walletSearchQuery.trim() || appState.walletFilterMode !== "all");
    if (bar) {
      bar.classList.toggle("is-open", appState.walletSearchOpen);
      bar.setAttribute("aria-hidden", String(!appState.walletSearchOpen));
    }
    if (btn) {
      btn.setAttribute("aria-expanded", String(appState.walletSearchOpen));
      btn.classList.toggle("is-open", appState.walletSearchOpen);
      btn.classList.toggle("has-filter", hasFilter);
      btn.classList.remove("is-active");
    }
    const pill = el("wallet-active-filter");
    const pillTxt = el("wallet-active-filter-text");
    if (pill && pillTxt) {
      const showPill = hasFilter && !appState.walletSearchOpen;
      pill.hidden = !showPill;
      if (showPill) {
        const parts = [];
        if (appState.walletFilterMode.startsWith("group:")) parts.push(`分组 #${appState.walletFilterMode.slice(6)}`);
        else if (appState.walletFilterMode === "pinned") parts.push("置顶");
        else if (appState.walletFilterMode === "ndef") parts.push("贴纸");
        else if (appState.walletFilterMode === "uid") parts.push("门禁/UID");
        if (appState.walletSearchQuery.trim()) parts.push(`关键词「${appState.walletSearchQuery.trim()}」`);
        pillTxt.textContent = `当前筛选：${parts.join(" · ")}`;
      }
    }
  }

  el("wallet-active-filter-clear")?.addEventListener("click", () => {
    appState.walletSearchQuery = "";
    appState.walletFilterMode = "all";
    if (el("wallet-search")) el("wallet-search").value = "";
    if (el("wallet-search-clear")) el("wallet-search-clear").hidden = true;
    renderWalletFilterChips();
    syncWalletSearchUi();
    renderWallet();
  });

  el("wallet-search-toggle")?.addEventListener("click", (e) => {
    appState.walletSearchOpen = !appState.walletSearchOpen;
    e.currentTarget?.blur?.();
    if (!appState.walletSearchOpen) el("wallet-search")?.blur?.();
    emitHaptic(false);
    syncWalletSearchUi();
  });

  let walletSearchTimer = null;
  el("wallet-search")?.addEventListener("input", (e) => {
    appState.walletSearchQuery = e.target.value || "";
    if (el("wallet-search-clear")) el("wallet-search-clear").hidden = !appState.walletSearchQuery;
    syncWalletSearchUi();
    clearTimeout(walletSearchTimer);
    walletSearchTimer = setTimeout(() => renderWallet(), 120);
  });
  el("wallet-search-clear")?.addEventListener("click", () => {
    appState.walletSearchQuery = "";
    if (el("wallet-search")) el("wallet-search").value = "";
    if (el("wallet-search-clear")) el("wallet-search-clear").hidden = true;
    syncWalletSearchUi();
    renderWallet();
  });
  el("wallet-filter-chips")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-wfilter]");
    if (!btn) return;
    appState.walletFilterMode = btn.dataset.wfilter || "all";
    for (const b of el("wallet-filter-chips").querySelectorAll("button[data-wfilter]")) {
      const on = b.dataset.wfilter === appState.walletFilterMode;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    emitHaptic(false);
    syncWalletSearchUi();
    renderWallet();
  });

  return {
    syncWalletBadges,
    getDisplayCards,
    getDistinctCardGroups,
    renderWalletFilterChips,
    syncWalletSearchUi,
    getScrollContainer,
    bindStackCardGestures,
    bindSimpleGestures,
    renderWallet,
  };
}
