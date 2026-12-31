/**
 * card_editor_controller.mjs — Card Edit Sheet Coordinator, Card Actions, Delete Motion & Context Menu.
 * Unidirectional DAG Level 2 (appearance & scene sub-controllers split in v3.4.0 build 401).
 */
import { bridge, hwState } from "./nfc.mjs";
import { logError, setBinaryStatus } from "./storage.mjs";
import { resolveCardUrl } from "./lab.mjs";
import { summarizeAutoSteps } from "./pro_pure.mjs";
import { createCardEditorAppearance } from "./card_editor_appearance.mjs";
import { createCardEditorScenes } from "./card_editor_scenes.mjs";
import {
  generateCardId,
  isValidAndroidPackage,
  kindLabel,
  ndefChangeWarning,
  normalizeBluetoothMac,
  normalizeTagUid,
  repairCardPayloadFromNdef,
  resolveEditableCardModel,
  validateBluetoothDeviceName,
} from "./app_state.mjs";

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
    getProToolsCtrl,
  } = ctx;

  let editModeType = "url";
  let editInitialAar = "";
  let editInitialBt = null;
  let editInitialVcard = null;
  let editInitialWifi = null;
  let editInitialPayload = "";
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

  const scenesCtrl = createCardEditorScenes({
    el,
    emitHaptic,
    getEditModeType: () => editModeType,
    setEditStatus,
    setEditSwatch: appearanceCtrl.setEditSwatch,
    updateEditAppearanceDot: appearanceCtrl.updateEditAppearanceDot,
  });

  function openEditSheet(cardId) {
    const card = appState.cards.find((c) => c.id === cardId);
    if (!card) return;
    appState.editingCardId = cardId;
    appState.editSheetOpen = true;
    setEditStatus("", false);

    repairCardPayloadFromNdef(card);
    const model = resolveEditableCardModel(card);
    editModeType = model.mode;

    el("edit-kind-badge").textContent = (model.mode === "url" && !model.url && model.aarPkg) ? "APP" : kindLabel(model.mode);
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
          scenesCtrl.syncEditMoreSummary();
        });
        grpChips.append(b);
      }
    }
    appearanceCtrl.loadForCard(card);

    el("edit-group-url").hidden = model.mode !== "url";
    el("edit-group-text").hidden = model.mode !== "text";
    el("edit-group-wifi").hidden = model.mode !== "wifi";
    el("edit-group-bt").hidden = model.mode !== "bluetooth";
    el("edit-group-vcard").hidden = model.mode !== "vcard";
    if (el("edit-group-auto")) el("edit-group-auto").hidden = model.mode !== "auto";
    el("edit-group-multi").hidden = model.mode !== "multi";
    el("edit-group-raw").hidden = model.mode !== "raw";

    editInitialWifi = null;
    editInitialPayload = "";
    editInitialAar = "";
    editInitialBt = null;
    editInitialVcard = null;

    if (model.mode === "url") {
      editInitialPayload = model.url || "";
      editInitialAar = model.aarPkg || "";
      el("edit-url").value = editInitialPayload;
      if (el("edit-aar")) el("edit-aar").value = editInitialAar;
      scenesCtrl.loadForUrlModel(editInitialPayload, editInitialAar);
    } else if (model.mode === "auto") {
      scenesCtrl.loadForAutoModel(model.autoSteps);
    } else if (model.mode === "text") {
      const val = (card.payloadText && card.payloadText !== card.uid)
        ? card.payloadText
        : ((card.summary && card.summary !== card.uid) ? card.summary : "");
      editInitialPayload = val;
      el("edit-text").value = val;
      scenesCtrl.resetNonUrlMode();
    } else if (model.mode === "wifi") {
      const initialSsid = card.payloadText || (card.summary || "").replace(/^Wi-Fi\s*·\s*/, "");
      let initialPass = card.wifiPass || "";
      if (!initialPass && card.ndefBase64) {
        try { initialPass = bridge?.extractWifiPass?.(card.ndefBase64) || ""; } catch (err) { logError("app", err); }
      }
      editInitialWifi = { ssid: initialSsid, pass: initialPass };
      el("edit-ssid").value = initialSsid;
      el("edit-pass").value = initialPass;
      scenesCtrl.resetNonUrlMode();
    } else if (model.mode === "bluetooth") {
      editInitialBt = { mac: model.btMac || "", name: model.btName || "" };
      if (el("edit-bt-mac")) el("edit-bt-mac").value = editInitialBt.mac;
      if (el("edit-bt-name")) el("edit-bt-name").value = editInitialBt.name;
      scenesCtrl.resetNonUrlMode();
    } else if (model.mode === "vcard") {
      editInitialVcard = { name: model.vcName || "", phone: model.vcPhone || "", email: model.vcEmail || "", url: model.vcUrl || "" };
      if (el("edit-vc-name")) el("edit-vc-name").value = editInitialVcard.name;
      if (el("edit-vc-phone")) el("edit-vc-phone").value = editInitialVcard.phone;
      if (el("edit-vc-email")) el("edit-vc-email").value = editInitialVcard.email;
      if (el("edit-vc-url")) el("edit-vc-url").value = editInitialVcard.url;
      scenesCtrl.resetNonUrlMode();
    } else if (model.mode === "multi") {
      const cnt = Array.isArray(card.multiRecords) ? card.multiRecords.length : 0;
      if (el("edit-multi-summary")) {
        el("edit-multi-summary").textContent = `${cnt > 0 ? `包含 ${cnt} 条记录` : "复合记录"}${card.aarPkg ? ` · AAR:${card.aarPkg}` : ""}${card.summary ? ` — ${card.summary}` : ""}`;
      }
      scenesCtrl.resetNonUrlMode();
    } else if (model.mode === "raw") {
      el("edit-raw-summary").textContent = card.summary || "已保存的原始 NDEF 字节数据";
      scenesCtrl.resetNonUrlMode();
    } else {
      scenesCtrl.resetNonUrlMode();
    }

    el("edit-write-tag").hidden = !card.ndefBase64;

    const uidGroup = el("edit-uid-group");
    const uidPrimarySlot = el("edit-uid-primary-slot");
    const moreFieldsBody = el("edit-more-fields-body");
    if (uidGroup && uidPrimarySlot && moreFieldsBody) {
      if (model.mode === "uid") {
        uidPrimarySlot.append(uidGroup);
      } else {
        moreFieldsBody.prepend(uidGroup);
      }
    }
    scenesCtrl.syncEditMoreSummary();

    const tileBtn = el("edit-set-tile");
    if (tileBtn) {
      const isTile = card.id === (bridge?.getQuickTileCardId?.() || hwState.quickTileCardId || "");
      tileBtn.hidden = !card.ndefBase64;
      tileBtn.textContent = isTile ? "已设为磁贴" : "设为磁贴卡";
    }

    const uidBtn = el("edit-sim-uid");
    if (card.uid) {
      uidBtn.hidden = false;
      uidBtn.textContent = card.id === hwState.activeRootCardId
        ? "当前 UID 已生效（点此还原）"
        : "Root 模拟";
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
    appState.editSheetOpen = false;
    appState.editingCardId = null;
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

    const newName = el("edit-name").value.trim();
    if (!newName) { setEditStatus("请输入卡片名称", true); return; }

    const uidRes = normalizeTagUid(el("edit-uid").value, card.ndefBase64 && card.kind !== "uid" ? card.uid : null);
    if (!uidRes.ok) { setEditStatus(uidRes.error, true); return; }

    let newKind = card.kind;
    let newNdef = card.ndefBase64 || "";
    let newSummary = card.summary || "";
    let newPayload = card.payloadText || "";
    let newWifiPass = card.wifiPass || "";
    let newAarPkg = card.aarPkg || "";
    let newBtMac = card.btMac || "";
    let newBtName = card.btName || "";
    let newVc = { name: card.vcName || "", phone: card.vcPhone || "", email: card.vcEmail || "", url: card.vcUrl || "" };
    let newAutoSteps = Array.isArray(card.autoSteps) ? card.autoSteps : undefined;

    if (editModeType === "url") {
      if (!scenesCtrl.syncCommInputBeforeSubmit()) return;
      const rawUrl = el("edit-url").value.trim();
      const parsedUrl = rawUrl === editInitialPayload ? editInitialPayload : resolveCardUrl(rawUrl);
      const aar = (el("edit-aar")?.value || "").trim();
      if (!parsedUrl && !aar) { setEditStatus("请至少填写链接或 Android 应用包名 AAR", true); return; }
      if (aar && !isValidAndroidPackage(aar)) { setEditStatus("应用包名格式有误（如 com.tencent.mm）", true); return; }
      const changed = parsedUrl !== editInitialPayload || aar !== editInitialAar || !newNdef;
      if (changed) {
        const encoded = aar
          ? (bridge?.encodeMultiNdef?.(JSON.stringify(parsedUrl ? [{ type: "url", value1: parsedUrl }] : []), aar) || "")
          : (bridge?.encodeNdef?.("url", parsedUrl, "") || "");
        if (!encoded) { setEditStatus("NDEF 重新编码失败，请检查链接或包名", true); return; }
        newNdef = encoded;
      }
      newKind = "url";
      newAarPkg = aar;
      newPayload = parsedUrl;
      newSummary = parsedUrl ? (aar ? `${parsedUrl} · AAR:${aar}` : parsedUrl) : `启动应用 · ${aar}`;
    } else if (editModeType === "text") {
      const input = el("edit-text").value;
      const text = input === editInitialPayload.replace(/\r\n?/g, "\n") ? editInitialPayload : input;
      if (!text.trim()) { setEditStatus("文本不能为空", true); return; }
      if (text !== editInitialPayload || !newNdef) {
        const encoded = bridge?.encodeNdef?.("text", text, "") || "";
        if (!encoded) { setEditStatus("文本 NDEF 编码失败，请检查输入内容", true); return; }
        newNdef = encoded;
      }
      newSummary = text;
      newPayload = text;
    } else if (editModeType === "wifi") {
      const ssid = el("edit-ssid").value;
      const pass = el("edit-pass").value;
      if (!ssid.trim()) { setEditStatus("Wi-Fi 名称不能为空", true); return; }
      const unchanged = editInitialWifi && ssid === editInitialWifi.ssid && pass === editInitialWifi.pass;
      if (!unchanged || !newNdef) {
        const encoded = bridge?.encodeNdef?.("wifi", ssid, pass) || "";
        if (!encoded) { setEditStatus("Wi-Fi NDEF 编码失败，请检查名称与密码", true); return; }
        newNdef = encoded;
      }
      newSummary = `Wi-Fi · ${ssid}`;
      newPayload = ssid;
      newWifiPass = pass;
    } else if (editModeType === "bluetooth") {
      const macRaw = (el("edit-bt-mac")?.value || "").trim();
      const cleanMac = normalizeBluetoothMac(macRaw);
      if (cleanMac.length !== 12) { setEditStatus("蓝牙 MAC 地址须为 12 位十六进制（如 AA:BB:CC:DD:EE:FF）", true); return; }
      const formattedMac = cleanMac.replace(/(..)(?=.)/g, "$1:");
      const devName = (el("edit-bt-name")?.value || "").trim();
      const unchanged = editInitialBt && formattedMac === editInitialBt.mac && devName === editInitialBt.name;
      if (!unchanged || !newNdef) {
        const btNameCheck = validateBluetoothDeviceName(devName);
        if (!btNameCheck.ok) { setEditStatus(btNameCheck.error, true); return; }
        const encoded = bridge?.encodeMultiNdef?.(JSON.stringify([{ type: "bluetooth", value1: cleanMac, value2: devName }]), "") || "";
        if (!encoded) { setEditStatus("蓝牙 OOB 编码失败", true); return; }
        newNdef = encoded;
      }
      newKind = "bluetooth";
      newBtMac = formattedMac;
      newBtName = devName;
      newPayload = formattedMac;
      newSummary = `蓝牙配对 · ${devName ? `${devName} (${formattedMac})` : formattedMac}`;
    } else if (editModeType === "vcard") {
      const vcName = (el("edit-vc-name")?.value || "").trim();
      const vcPhone = (el("edit-vc-phone")?.value || "").trim();
      const vcEmail = (el("edit-vc-email")?.value || "").trim();
      const vcUrl = (el("edit-vc-url")?.value || "").trim();
      const unchanged = editInitialVcard && vcName === editInitialVcard.name && vcPhone === editInitialVcard.phone && vcEmail === editInitialVcard.email && vcUrl === editInitialVcard.url;
      if (!unchanged || !newNdef) {
        if (!vcName && !vcPhone && !vcEmail && !vcUrl) { setEditStatus("请至少填写一项名片信息", true); return; }
        const encoded = bridge?.encodeVcard?.(vcName, vcPhone, vcEmail, vcUrl) || "";
        if (!encoded) { setEditStatus("电子名片编码失败", true); return; }
        newNdef = encoded;
        newKind = "vcard";
        newVc = { name: vcName, phone: vcPhone, email: vcEmail, url: vcUrl };
        newPayload = [vcName, vcPhone, vcEmail, vcUrl].filter(Boolean).join(" / ");
        newSummary = newPayload;
      }
    } else if (editModeType === "auto") {
      const validSteps = scenesCtrl.collectValidEditAutoSteps();
      if (!validSteps.length) { setEditStatus("请至少填写一步有效动作", true); return; }
      const triggerUri = card.payloadText || `nfcvault://auto/${card.id}`;
      if (!newNdef) {
        const encoded = bridge?.encodeNdef?.("url", triggerUri, "") || "";
        if (!encoded) { setEditStatus("组合任务 NDEF 编码失败", true); return; }
        newNdef = encoded;
      }
      newKind = "auto";
      newAutoSteps = validSteps;
      newPayload = triggerUri;
      newSummary = summarizeAutoSteps(validSteps);
    } else if (editModeType === "uid") {
      if (!uidRes.uid) { setEditStatus("纯 UID 卡需要保留卡号", true); return; }
      newSummary = `静态卡号 · ${uidRes.uid}`;
    }

    if (editModeType !== "uid" && !String(newNdef || "").trim()) {
      setEditStatus("NDEF 编码数据为空，已阻止保存", true);
      return;
    }

    const before = card.ndefBase64;
    const warning = ndefChangeWarning(before, newNdef);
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
          target.kind = newKind;
          target.name = newName;
          target.uid = uidRes.uid;
          target.group = (el("edit-group")?.value || "").trim().slice(0, 12);
          target.theme = draftAppearance.swatch;
          target.pattern = draftAppearance.pattern;
          target.patternText = draftAppearance.patternText;
          target.bgImage = finalBg;
          target.bgStyle = draftAppearance.bgStyle;
          target.ndefBase64 = newNdef;
          target.summary = newSummary;
          target.payloadText = newPayload;
          target.wifiPass = newWifiPass;
          target.aarPkg = newAarPkg;
          target.btMac = newBtMac;
          target.btName = newBtName;
          target.vcName = newVc.name;
          target.vcPhone = newVc.phone;
          target.vcEmail = newVc.email;
          target.vcUrl = newVc.url;
          if (newAutoSteps !== undefined) target.autoSteps = newAutoSteps;
          return draft;
        },
        { candidateImagesToClean: candidateCleanup, errorMsg: "保存卡片修改失败，已回滚" }
      );
      if (!ok) return;

      const updated = appState.cards.find((c) => c.id === editedId);
      if (updated && updated.id === hwState.activeHceId && updated.ndefBase64) {
        bridge?.activateHceCard(updated.id, updated.name || "NFC 贴纸", updated.ndefBase64);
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
