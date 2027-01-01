/**
 * card_editor_controller.mjs — Unified Card Edit Sheet Coordinator, Card Actions, Delete Motion & Context Menu.
 * Mounts the single #unified-card-builder shared with the Read Page so editing and creation share
 * one identical UI, validation, encoding, and async media-resolution pipeline (v3.4.0 build 403).
 */
import { bridge, hwState } from "./nfc.mjs";
import { logError, setBinaryStatus } from "./storage.mjs";
import { createCardEditorAppearance } from "./card_editor_appearance.mjs";
import {
  hydrateUnifiedBuilderForCard,
  resolveEditedCardSubmission,
} from "./card_editor_form.mjs";
import {
  generateCardId,
  inferBuilderKindForCard,
  kindLabel,
  ndefChangeWarning,
  normalizeTagUid,
  repairCardPayloadFromNdef,
  resolveEditableCardModel,
} from "./app_state.mjs";

const BUILDER_KIND_BADGES = Object.freeze({
  url: "URL",
  text: "TEXT",
  wifi: "WI-FI",
  uid: "UID",
  "app-launch": "APP",
  "music-tpl": "影音",
  "car-nav": "导航",
  "bt-oob": "蓝牙",
  "smart-home": "家居",
  "auto-task": "任务",
  vcard: "名片",
  "quick-link": "链接",
  "move-car": "联系",
  "pay-link": "付款",
  "ice-card": "ICE",
  "print-tag": "3D",
  __multi__: "复合",
  __raw__: "NDEF",
});

export function createCardEditorController(ctx) {
  const {
    el,
    appState,
    landscapeMedia,
    showToast,
    emitHaptic,
    confirmTask,
    commitCards,
    recordCardUsage,
    syncBackInterceptor,
    getDistinctCardGroups,
    renderWallet,
    renderWriteSources,
    stopWriteModeSafely,
    renderFocusStage,
    startEmulatingCard,
    stopAllEmulationAndCloseFocus,
    setDesiredEmulation,
    reconcileEmulation,
    updateClearButtonState,
    setFormStatus,
    selectTab,
    selectSplitTab,
    showShareQr,
    openColorPicker,
    getReadCtrl,
    getLabCtrl,
    getProToolsCtrl,
  } = ctx;

  let editActiveKind = "url";
  let editInitialKind = "url";
  let editInitialName = "";
  let editInitialState = { wifi: null, payload: "", aar: "", bt: null, vcard: null, sceneSig: "" };
  let readDraftSnapshot = null;
  let cardMenuCardId = "";
  let cardMenuOpenedAt = 0;
  const deletingCardIds = new Set();

  function setEditStatus(msg, error = false) {
    setBinaryStatus(el("edit-status"), msg, error);
  }

  const appearanceCtrl = createCardEditorAppearance({
    el,
    appState,
    syncBackInterceptor,
    updateClearButtonState,
    setFormStatus,
    setEditStatus,
    openColorPicker,
  });

  function syncEditMoreSummary() {
    const uidVal = (el("edit-uid")?.value || "").trim();
    const grpVal = (el("edit-group")?.value || "").trim();
    const aarVal = (el("edit-aar")?.value || "").trim();
    const showAar = editActiveKind === "url" || editActiveKind === "music-tpl";
    if (el("edit-aar-wrap")) el("edit-aar-wrap").hidden = !showAar;
    const parts = [];
    if (editActiveKind !== "uid" && uidVal) parts.push("UID");
    if (grpVal) parts.push(`#${grpVal}`);
    if (showAar && aarVal) parts.push("AAR");
    if (el("edit-more-fields-summary")) {
      el("edit-more-fields-summary").textContent = parts.length
        ? `已填：${parts.join(" · ")}`
        : (editActiveKind === "uid" ? "分组标签等可选属性" : "卡号 UID、分组标签与可选包名");
    }
  }

  function syncEditUidSlot() {
    const uidGroup = el("edit-uid-group");
    const uidPrimarySlot = el("edit-uid-primary-slot");
    const moreFieldsBody = el("edit-more-fields-body");
    if (!uidGroup || !uidPrimarySlot || !moreFieldsBody) return;
    if (editActiveKind === "uid") uidPrimarySlot.append(uidGroup);
    else moreFieldsBody.prepend(uidGroup);
  }

  function parkSpecialEditGroups() {
    const parking = el("edit-special-parking");
    for (const id of ["edit-group-multi", "edit-group-raw"]) {
      const node = el(id);
      if (node) {
        node.hidden = true;
        if (parking) parking.append(node);
      }
    }
  }

  function mountUnifiedBuilderIntoEdit() {
    const builder = el("unified-card-builder");
    const editSlot = el("edit-builder-slot");
    const nameSlot = el("builder-name-slot");
    const readNameGroup = el("read-name-group");
    const readNameParking = el("read-name-parking");
    const editNameGroup = el("edit-name-group");
    if (builder && editSlot && builder.parentElement !== editSlot) editSlot.append(builder);
    if (readNameGroup && readNameParking) readNameParking.append(readNameGroup);
    if (editNameGroup && nameSlot) nameSlot.append(editNameGroup);
  }

  function restoreUnifiedBuilderToRead() {
    const builder = el("unified-card-builder");
    const readSlot = el("read-builder-slot");
    const nameSlot = el("builder-name-slot");
    const readNameGroup = el("read-name-group");
    const editNameGroup = el("edit-name-group");
    const editNameParking = el("edit-name-parking");
    const uidGroup = el("edit-uid-group");
    const moreFieldsBody = el("edit-more-fields-body");
    if (uidGroup && moreFieldsBody) moreFieldsBody.prepend(uidGroup);
    parkSpecialEditGroups();
    if (editNameGroup && editNameParking) editNameParking.append(editNameGroup);
    if (readNameGroup && nameSlot) nameSlot.append(readNameGroup);
    if (builder && readSlot && builder.parentElement !== readSlot) readSlot.append(builder);
  }

  function handleBuilderKindChanged(nextKind) {
    if (!appState.editSheetOpen) return;
    editActiveKind = nextKind;
    parkSpecialEditGroups();
    if (el("edit-kind-badge")) {
      el("edit-kind-badge").textContent = BUILDER_KIND_BADGES[nextKind] || kindLabel(nextKind);
    }
    syncEditUidSlot();
    syncEditMoreSummary();
    appearanceCtrl.updateEditAppearanceDot();
  }

  el("edit-uid")?.addEventListener("input", () => syncEditMoreSummary());
  el("edit-group")?.addEventListener("input", () => syncEditMoreSummary());
  el("edit-aar")?.addEventListener("input", () => syncEditMoreSummary());

  function openEditSheet(cardId) {
    const card = appState.cards.find((c) => c.id === cardId);
    if (!card) return;
    if (!appState.editSheetOpen) {
      readDraftSnapshot = getReadCtrl()?.captureBuilderDraft?.() || null;
    }
    appState.editingCardId = cardId;
    appState.editSheetOpen = true;
    setEditStatus("", false);

    repairCardPayloadFromNdef(card);
    const model = resolveEditableCardModel(card);
    const targetKind = inferBuilderKindForCard(card, model);
    editInitialKind = targetKind;
    editActiveKind = targetKind;
    editInitialName = card.name || "";

    mountUnifiedBuilderIntoEdit();
    getProToolsCtrl()?.applySceneGridExpanded?.(false, false);

    el("edit-kind-badge").textContent = BUILDER_KIND_BADGES[targetKind] || kindLabel(model.mode);
    el("edit-name").value = card.name || "";
    el("edit-uid").value = card.uid || "";
    if (el("edit-group")) el("edit-group").value = card.group || "";
    const grpChips = el("edit-group-chips");
    if (grpChips) {
      grpChips.replaceChildren();
      const existingGroups = getDistinctCardGroups();
      grpChips.hidden = existingGroups.length === 0;
      for (const g of existingGroups) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "uri-chip" + (card.group === g ? " is-active" : "");
        b.textContent = `#${g}`;
        b.addEventListener("click", () => {
          if (el("edit-group")) el("edit-group").value = g;
          for (const x of grpChips.querySelectorAll("button")) x.classList.toggle("is-active", x === b);
          syncEditMoreSummary();
        });
        grpChips.append(b);
      }
    }
    appearanceCtrl.loadForCard(card);
    parkSpecialEditGroups();
    getReadCtrl()?.clearBuilderInputsForEdit?.();
    editInitialState = hydrateUnifiedBuilderForCard({
      targetKind,
      card,
      model,
      el,
      getReadCtrl,
      getLabCtrl,
      getProToolsCtrl,
    });

    el("edit-write-tag").hidden = !card.ndefBase64;
    syncEditUidSlot();
    syncEditMoreSummary();

    const tileBtn = el("edit-set-tile");
    if (tileBtn) {
      const isTile = card.id === (bridge?.getQuickTileCardId?.() || hwState.quickTileCardId || "");
      tileBtn.hidden = !card.ndefBase64;
      tileBtn.textContent = isTile ? "已设为磁贴" : "设为磁贴卡";
    }

    const uidBtn = el("edit-sim-uid");
    if (card.uid) {
      uidBtn.hidden = false;
      uidBtn.textContent = card.id === hwState.activeRootCardId ? "当前 UID 已生效（点此还原）" : "Root 模拟";
    } else {
      uidBtn.hidden = true;
    }

    if (el("edit-appearance-fold")) el("edit-appearance-fold").open = false;
    if (el("edit-more-fields-fold")) el("edit-more-fields-fold").open = false;
    if (el("edit-more-actions-fold")) el("edit-more-actions-fold").open = false;
    appearanceCtrl.updateEditAppearanceDot();
    const sheetEl = el("edit-sheet");
    if (sheetEl) sheetEl.scrollTop = 0;
    el("edit-backdrop").classList.add("is-open");
    el("edit-backdrop").setAttribute("aria-hidden", "false");
    sheetEl.classList.add("is-open");
    sheetEl.setAttribute("aria-hidden", "false");
    requestAnimationFrame(() => { if (sheetEl) sheetEl.scrollTop = 0; });
    syncBackInterceptor();
  }

  function closeEditSheet(committed = false) {
    appearanceCtrl.resetOnClose(committed);
    const snap = readDraftSnapshot;
    readDraftSnapshot = null;
    appState.editSheetOpen = false;
    appState.editingCardId = null;
    restoreUnifiedBuilderToRead();
    if (snap) getReadCtrl()?.restoreBuilderDraft?.(snap);
    el("edit-backdrop").classList.remove("is-open");
    el("edit-backdrop").setAttribute("aria-hidden", "true");
    el("edit-sheet").classList.remove("is-open");
    el("edit-sheet").setAttribute("aria-hidden", "true");
    syncBackInterceptor();
  }

  el("edit-backdrop").addEventListener("click", () => closeEditSheet(false));
  el("edit-close").addEventListener("click", () => closeEditSheet(false));

  el("edit-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const card = appState.cards.find((c) => c.id === appState.editingCardId);
    if (!card) return;

    const inputName = el("edit-name").value.trim();
    if (!inputName && editActiveKind !== "music-tpl") {
      setEditStatus("请输入卡片名称", true);
      return;
    }

    const uidRes = normalizeTagUid(el("edit-uid").value, card.ndefBase64 && card.kind !== "uid" ? card.uid : null);
    if (!uidRes.ok) { setEditStatus(uidRes.error, true); return; }

    const resolved = resolveEditedCardSubmission({
      card,
      inputName,
      uid: uidRes.uid,
      editActiveKind,
      editInitialKind,
      editInitialName,
      initial: editInitialState,
      el,
      setEditStatus,
      getLabCtrl,
      getProToolsCtrl,
    });
    if (!resolved) return;

    const before = card.ndefBase64;
    const warning = ndefChangeWarning(before, resolved.newNdef);
    if (warning) confirmTask("确认修改卡片", warning, "继续保存", applyEdit, true);
    else applyEdit();

    function applyEdit() {
      if (appState.editingCardId !== card.id ||
          appState.cards.find(c => c.id === card.id)?.ndefBase64 !== before) {
        setEditStatus("卡片已变化，请重新打开编辑页", true);
        return;
      }
      const prevBg = card.bgImage || "";
      const draftAppearance = appearanceCtrl.getDraftState();
      const finalBg = draftAppearance.bgImage;
      const candidateCleanup = [
        ...draftAppearance.tempBgFiles.filter((tmp) => tmp !== finalBg),
        ...(prevBg && prevBg !== finalBg ? [prevBg] : []),
      ];
      const editedId = card.id;

      const ok = commitCards(
        (draft) => {
          const target = draft.find((c) => c.id === editedId);
          if (!target) return draft;
          target.updatedAt = Date.now();
          target.kind = resolved.newKind;
          if (resolved.newSceneKind) target.sceneKind = resolved.newSceneKind;
          else delete target.sceneKind;
          if (resolved.newSceneData) target.sceneData = resolved.newSceneData;
          else delete target.sceneData;
          target.name = resolved.finalName;
          target.uid = uidRes.uid;
          target.group = (el("edit-group")?.value || "").trim().slice(0, 12);
          target.theme = draftAppearance.swatch;
          target.pattern = draftAppearance.pattern;
          target.patternText = draftAppearance.patternText;
          target.bgImage = finalBg;
          target.bgStyle = draftAppearance.bgStyle;
          target.ndefBase64 = resolved.newNdef;
          target.summary = resolved.newSummary;
          target.payloadText = resolved.newPayload;
          target.wifiPass = resolved.newWifiPass;
          target.aarPkg = resolved.newAarPkg;
          target.btMac = resolved.newBtMac;
          target.btName = resolved.newBtName;
          target.vcName = resolved.newVc.name;
          target.vcPhone = resolved.newVc.phone;
          target.vcEmail = resolved.newVc.email;
          target.vcUrl = resolved.newVc.url;
          if (resolved.newMultiRecords !== undefined) target.multiRecords = resolved.newMultiRecords;
          if (resolved.newAutoSteps !== undefined) target.autoSteps = resolved.newAutoSteps;
          else delete target.autoSteps;
          return draft;
        },
        { candidateImagesToClean: candidateCleanup, errorMsg: "保存卡片修改失败，已回滚" }
      );
      if (!ok) return;

      const updated = appState.cards.find((c) => c.id === editedId);
      if (updated && updated.id === hwState.activeHceId) {
        if (updated.ndefBase64) {
          bridge?.activateHceCard(updated.id, updated.name || "NFC 贴纸", updated.ndefBase64);
        } else {
          hwState.lastApduStatus = "";
          setDesiredEmulation("off");
          reconcileEmulation();
        }
      }
      if (resolved.pendingMusicCandidateId && updated) {
        getLabCtrl()?.maybeFetchMusicCover?.(updated, "", resolved.pendingMusicCandidateId, { replaceExistingCover: true });
      }
      renderWallet();
      renderWriteSources();
      closeEditSheet(true);
    }
  });

  function triggerCardLocal(card) {
    if (!card) return;
    if (card.kind === "auto" && Array.isArray(card.autoSteps) && card.autoSteps.length > 0) {
      if (typeof bridge?.runAutomationStepsAsync === "function") {
        recordCardUsage(card.id);
        bridge.runAutomationStepsAsync(JSON.stringify(card.autoSteps), card.name || "组合任务");
        return;
      }
      showToast("当前环境不支持本机组合任务", true);
      return;
    }
    try {
      const rawRes = bridge?.triggerLocalCard?.(
        card.ndefBase64 || "",
        card.kind || "",
        card.payloadText || card.summary || "",
        card.wifiPass || "",
        card.uid || ""
      );
      const res = rawRes ? JSON.parse(rawRes) : { ok: false, message: "当前环境不支持本机触发" };
      if (res.ok) recordCardUsage(card.id);
      else showToast(res.message || "本机触发失败", true);
    } catch {
      showToast("本机触发异常，请检查卡片内容", true);
    }
  }

  function triggerCardUidSim(card, onBeforeRun) {
    if (!card || !card.uid) return;
    const restore = card.id === hwState.activeRootCardId || (appState.desiredEmulation.mode === "root" && appState.desiredEmulation.cardId === card.id);
    if (!hwState.nfcEnabled && !appState.transition) return showToast("请先开启系统 NFC", true);
    if (restore) {
      onBeforeRun?.();
      appState.inlineCardId = "";
      setDesiredEmulation("off");
      reconcileEmulation(card.id);
      return;
    }
    confirmTask("Root 模拟",
      "此操作会重启系统 NFC，期间刷卡会暂时中断。", "继续", () => {
      onBeforeRun?.();
      if (!appState.focusCardId && !card.ndefBase64) {
        startEmulatingCard(card);
      } else {
        setDesiredEmulation("root", card.id);
        reconcileEmulation();
      }
    });
  }

  function animateWalletNeighborsFlip(firstRects) {
    if (!firstRects || firstRects.size === 0) return;
    const stack = el("wallet-stack");
    if (!stack) return;
    for (const node of stack.querySelectorAll(".wallet-card[data-card-id]")) {
      const prev = firstRects.get(node.dataset.cardId);
      if (!prev) continue;
      const next = node.getBoundingClientRect();
      const dx = prev.left - next.left;
      const dy = prev.top - next.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      if (typeof node.animate === "function") {
        node.animate(
          [
            { transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)` },
            { transform: "translate3d(0, 0, 0)" },
          ],
          { duration: 240, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
        );
      }
    }
  }

  function deleteCardById(delId) {
    if (!delId || deletingCardIds.has(delId)) return;
    const target = appState.cards.find((c) => c.id === delId);
    const oldBg = target?.bgImage || "";
    const wasFocused = delId === appState.focusCardId;
    const reducedMotion = document.documentElement?.dataset?.motion === "off";

    // Snapshot DOM state BEFORE transactional commit so we can animate smoothly once commit succeeds.
    const stack = el("wallet-stack");
    const walletCardEl = (!wasFocused && stack)
      ? Array.from(stack.children).find((n) => n?.dataset?.cardId === delId) || null
      : null;
    const focusCardEl = wasFocused ? el("focus-card") : null;
    const firstRects = new Map();
    if (!reducedMotion && walletCardEl && stack) {
      for (const node of stack.querySelectorAll(".wallet-card[data-card-id]")) {
        if (node.dataset.cardId && node.dataset.cardId !== delId) {
          firstRects.set(node.dataset.cardId, node.getBoundingClientRect());
        }
      }
    }

    const ok = commitCards(
      (draft) => draft.filter((c) => c.id !== delId),
      { candidateImagesToClean: oldBg ? [oldBg] : [], errorMsg: "删除卡片失败，已回滚" }
    );
    if (!ok) return;

    const finalizeStateAndRender = () => {
      deletingCardIds.delete(delId);
      if (wasFocused) {
        stopAllEmulationAndCloseFocus();
      } else if (delId === hwState.activeRootCardId || appState.desiredEmulation.cardId === delId || appState.transition?.targetCardId === delId) {
        appState.inlineCardId = "";
        setDesiredEmulation("off");
        reconcileEmulation(delId);
      } else if (delId === hwState.activeHceId) {
        hwState.lastApduStatus = "";
        setDesiredEmulation("off");
        reconcileEmulation();
      }
      if (delId === appState.selectedWriteSourceId) {
        appState.selectedWriteSourceId = "";
        if (typeof stopWriteModeSafely === "function") {
          stopWriteModeSafely({ clearPendingSync: true });
        } else {
          hwState.writeMode = false;
          hwState.writeLabel = "";
          bridge?.stopWriteMode?.();
        }
      }
      renderWallet();
      renderWriteSources();
      if (!reducedMotion && !wasFocused && firstRects.size > 0) {
        animateWalletNeighborsFlip(firstRects);
      }
    };

    const animTarget = wasFocused ? focusCardEl : walletCardEl;
    if (!reducedMotion && animTarget && typeof animTarget.animate === "function") {
      deletingCardIds.add(delId);
      animTarget.classList.add("is-deleting");
      let settled = false;
      let anim = null;
      const done = () => {
        if (settled) return;
        settled = true;
        animTarget.classList.remove("is-deleting");
        finalizeStateAndRender();
        try { anim?.cancel(); } catch (err) { logError("delete.animCancel", err); }
      };
      anim = animTarget.animate(
        [
          { opacity: 1, transform: "scale(1) translate3d(0, 0, 0)", filter: "blur(0px)" },
          { opacity: 0, transform: "scale(0.92) translate3d(0, -10px, 0)", filter: "blur(4px)" },
        ],
        { duration: 210, easing: "cubic-bezier(0.32, 0, 0.2, 1)", fill: "forwards" }
      );
      anim.onfinish = done;
      anim.oncancel = done;
      setTimeout(done, 260);
      return;
    }

    finalizeStateAndRender();
  }

  function openCardMenu(cardId, clientX, clientY) {
    const card = appState.cards.find((c) => c.id === cardId);
    if (!card) return;
    cardMenuCardId = card.id;
    appState.cardMenuOpen = true;
    cardMenuOpenedAt = Date.now();

    const canLocalTrigger = Boolean(card.ndefBase64 || (card.kind !== "uid" && card.payloadText));
    if (el("cmenu-pin-label")) {
      el("cmenu-pin-label").textContent = card.pinned ? "取消置顶" : "置顶卡片";
    }
    if (el("cmenu-shortcut")) {
      el("cmenu-shortcut").hidden = !card.ndefBase64 && !card.payloadText;
    }
    if (el("cmenu-share")) {
      el("cmenu-share").hidden = card.kind === "auto";
    }
    const trigBtn = el("cmenu-trigger");
    const trigLabel = el("cmenu-trigger-label");
    if (canLocalTrigger) {
      trigBtn.hidden = false;
      trigBtn.dataset.mode = "local";
      trigLabel.textContent = "本机触发";
    } else if (card.uid) {
      trigBtn.hidden = false;
      trigBtn.dataset.mode = "uid";
      trigLabel.textContent = card.id === hwState.activeRootCardId ? "还原系统 UID" : "Root 模拟";
    } else {
      trigBtn.hidden = true;
      trigBtn.dataset.mode = "";
    }

    const menu = el("card-context-menu");
    const backdrop = el("card-menu-backdrop");
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const mw = Math.max(184, menu.offsetWidth || 192);
    const mh = Math.max(210, menu.offsetHeight || 248);
    const rootStyle = window.getComputedStyle(document.documentElement);
    const safeTop = parseFloat(rootStyle.getPropertyValue("--safe-top")) || 0;
    const safeBottom = parseFloat(rootStyle.getPropertyValue("--safe-bottom")) || 0;
    const padX = 12;
    const padTop = Math.max(16, Math.round(safeTop) + 12);
    const padBottom = Math.max(24, Math.round(safeBottom) + 16);

    let left = clientX - mw / 2;
    left = Math.max(padX, Math.min(vw - mw - padX, left));

    let top = clientY + 12;
    let flipUp = false;
    if (top + mh > vh - padBottom) {
      top = clientY - mh - 12;
      flipUp = true;
    }
    top = Math.max(padTop, Math.min(vh - mh - padBottom, top));

    const ox = Math.max(16, Math.min(mw - 16, clientX - left));
    const oy = flipUp ? mh : 0;
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
    menu.style.transformOrigin = `${Math.round(ox)}px ${Math.round(oy)}px`;

    backdrop.classList.add("is-open");
    backdrop.setAttribute("aria-hidden", "false");
    menu.classList.add("is-open");
    menu.setAttribute("aria-hidden", "false");
    syncBackInterceptor();
  }

  function closeCardMenu() {
    if (!appState.cardMenuOpen) return;
    appState.cardMenuOpen = false;
    cardMenuCardId = "";
    el("card-menu-backdrop").classList.remove("is-open");
    el("card-menu-backdrop").setAttribute("aria-hidden", "true");
    el("card-context-menu").classList.remove("is-open");
    el("card-context-menu").setAttribute("aria-hidden", "true");
    syncBackInterceptor();
  }

  el("card-menu-backdrop").addEventListener("pointerdown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    closeCardMenu();
  });

  el("cmenu-trigger").addEventListener("click", () => {
    if (Date.now() - cardMenuOpenedAt < 160) return;
    const card = appState.cards.find((c) => c.id === cardMenuCardId);
    const mode = el("cmenu-trigger").dataset.mode;
    closeCardMenu();
    if (!card) return;
    if (mode === "local") triggerCardLocal(card);
    else if (mode === "uid") triggerCardUidSim(card);
  });

  el("cmenu-edit").addEventListener("click", () => {
    if (Date.now() - cardMenuOpenedAt < 160) return;
    const cid = cardMenuCardId;
    closeCardMenu();
    if (cid) openEditSheet(cid);
  });

  function toggleCardPinned(cardId) {
    const card = appState.cards.find((c) => c.id === cardId);
    if (!card) return;
    const nextPin = !card.pinned;
    const ok = commitCards((draft) => {
      const t = draft.find((item) => item.id === cardId);
      if (t) t.pinned = nextPin;
      return draft;
    });
    if (!ok) return;
    renderWallet();
    renderWriteSources();
    showToast(nextPin ? `已置顶「${card.name}」` : `已取消置顶「${card.name}」`, false);
  }

  function requestDesktopShortcut(card) {
    if (!card) return;
    const ok = bridge?.pinCardShortcut?.(card.id, card.name || "NFC 贴纸", "trigger");
    if (ok) {
      showToast(`已请求将「${card.name}」添加到手机桌面`, false);
    } else {
      showToast("当前桌面不支持固定快捷方式，请在系统权限中允许创建桌面快捷方式", true);
    }
  }

  el("cmenu-pin")?.addEventListener("click", () => {
    if (Date.now() - cardMenuOpenedAt < 160) return;
    const cid = cardMenuCardId;
    closeCardMenu();
    if (cid) toggleCardPinned(cid);
  });

  el("cmenu-shortcut")?.addEventListener("click", () => {
    if (Date.now() - cardMenuOpenedAt < 160) return;
    const card = appState.cards.find((c) => c.id === cardMenuCardId);
    closeCardMenu();
    if (card) requestDesktopShortcut(card);
  });

  el("edit-set-tile")?.addEventListener("click", () => {
    const card = appState.cards.find((c) => c.id === appState.editingCardId);
    if (!card || !card.ndefBase64) return;
    bridge?.setQuickTileCardId?.(card.id);
    if (el("edit-set-tile")) el("edit-set-tile").textContent = "已设为磁贴";
    showToast(`已将「${card.name}」设为控制中心快捷磁贴卡`, false);
  });

  el("cmenu-share").addEventListener("click", () => {
    if (Date.now() - cardMenuOpenedAt < 160) return;
    const card = appState.cards.find((c) => c.id === cardMenuCardId);
    closeCardMenu();
    if (card) showShareQr(card);
  });

  el("cmenu-delete").addEventListener("click", () => {
    if (Date.now() - cardMenuOpenedAt < 160) return;
    const card = appState.cards.find((c) => c.id === cardMenuCardId);
    closeCardMenu();
    if (!card) return;
    confirmTask("删除卡片", `确定删除「${card.name || "此卡片"}」吗？删除后无法恢复。`, "删除卡片", () => {
      deleteCardById(card.id);
    }, true);
  });



  el("edit-write-tag").addEventListener("click", () => {
    const card = appState.cards.find((c) => c.id === appState.editingCardId);
    if (!card || !card.ndefBase64) return;
    const cardId = card.id;
    if (appState.focusCardId) stopAllEmulationAndCloseFocus();
    closeEditSheet(false);
    appState.pendingStickerSync = null;
    appState.selectedWriteSourceId = cardId;
    if (landscapeMedia.matches) {
      selectSplitTab("write", true, true);
    } else {
      selectTab("write", true, true);
    }
  });

  el("edit-sim-uid").addEventListener("click", () => {
    const card = appState.cards.find((c) => c.id === appState.editingCardId);
    triggerCardUidSim(card, () => closeEditSheet(false));
  });

  el("edit-copy").addEventListener("click", () => {
    const card = appState.cards.find((c) => c.id === appState.editingCardId);
    if (!card) return;
    const text = [card.name, card.summary, card.uid ? `UID: ${card.uid}` : ""].filter(Boolean).join(" | ");
    bridge?.copyText(text);
    closeEditSheet(false);
  });

  el("edit-open-multi")?.addEventListener("click", () => {
    const card = appState.cards.find((c) => c.id === appState.editingCardId);
    if (!card) return;
    if (getProToolsCtrl()?.openMultiEditorForCard?.(card)) closeEditSheet(false);
  });

  el("edit-duplicate")?.addEventListener("click", () => {
    const src = appState.cards.find((c) => c.id === appState.editingCardId);
    if (!src) return;
    const newId = generateCardId();
    const copy = {
      ...src,
      id: newId,
      name: `${(src.name || "卡片").slice(0, 26)} (副本)`,
      bgStyle: src.bgStyle ? { ...src.bgStyle } : null,
      sceneData: src.sceneData && typeof src.sceneData === "object" ? { ...src.sceneData } : src.sceneData,
      multiRecords: Array.isArray(src.multiRecords) ? src.multiRecords.map((r) => ({ ...r })) : src.multiRecords,
      autoSteps: Array.isArray(src.autoSteps) ? src.autoSteps.map((s) => ({ ...s })) : src.autoSteps,
      useCount: 0,
      lastUsedAt: 0,
      pinned: false,
      createdAt: Date.now(),
    };
    if (copy.kind === "auto") {
      const nextUri = `nfcvault://auto/${newId}`;
      copy.payloadText = nextUri;
      const reEncoded = bridge?.encodeNdef?.("url", nextUri, "") || "";
      if (!reEncoded) {
        setEditStatus("复制组合任务重新编码失败，请重试", true);
        return;
      }
      copy.ndefBase64 = reEncoded;
    }
    const ok = commitCards((draft) => {
      const idx = draft.findIndex((x) => x.id === src.id);
      if (idx >= 0) draft.splice(idx + 1, 0, copy);
      else draft.unshift(copy);
      return draft;
    });
    if (!ok) return;
    renderWallet();
    renderWriteSources();
    closeEditSheet(false);
    showToast(`已创建副本「${copy.name}」`, false);
  });

  return {
    previewThumbStyle: appearanceCtrl.previewThumbStyle,
    renderCreateBgPreview: appearanceCtrl.renderCreateBgPreview,
    renderEditBgPreview: appearanceCtrl.renderEditBgPreview,
    setSliderProgress: appearanceCtrl.setSliderProgress,
    syncBgEditorUi: appearanceCtrl.syncBgEditorUi,
    openBgEditor: appearanceCtrl.openBgEditor,
    closeBgEditor: appearanceCtrl.closeBgEditor,
    handleCardImagePicked: appearanceCtrl.handleCardImagePicked,
    setEditStatus,
    setEditSwatch: appearanceCtrl.setEditSwatch,
    updateEditAppearanceDot: appearanceCtrl.updateEditAppearanceDot,
    setEditPattern: appearanceCtrl.setEditPattern,
    handleBuilderKindChanged,
    openEditSheet,
    closeEditSheet,
    triggerCardLocal,
    triggerCardUidSim,
    deleteCardById,
    openCardMenu,
    closeCardMenu,
    toggleCardPinned,
    requestDesktopShortcut,
  };
}
