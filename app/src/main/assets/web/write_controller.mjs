/**
 * write_controller.mjs — Physical NFC Tag Writer, Write Sources List & Targeted Sticker Sync.
 * Unidirectional DAG Level 2.
 */
import { bridge, hwState } from "./nfc.mjs";
import { logError } from "./storage.mjs";
import {
  applyCardThemeVisual,
  base64ByteLength,
  bgUrlFor,
  normalizeTargetTagSnapshot,
} from "./app_state.mjs";

export function createWriteController(ctx) {
  const {
    el,
    appState,
    landscapeMedia,
    writeSessionCtrl,
    showToast,
    emitHaptic,
    confirmTask,
    isGlobalInfoHidden,
    selectTab,
    selectSplitTab,
    setScanPreviewCompact,
    renderWallet,
    stopLabTools,
    stopProTools,
    getProToolsCtrl,
  } = ctx;

  function getFirstWritableSourceId() {
    if (appState.writeDraft?.ndefBase64) return appState.writeDraft.id;
    if (!appState.scannedWriteDismissed && appState.scannedData?.hasNdef && appState.scannedData.ndefBase64) return "__scanned__";
    const firstCard = appState.cards.find((c) => Boolean(c.ndefBase64));
    return firstCard ? firstCard.id : "";
  }

  function ensureWriteSourceSelected() {
    if (appState.selectedWriteSourceId && resolveWritePayload(appState.selectedWriteSourceId)) {
      return appState.selectedWriteSourceId;
    }
    const fallback = getFirstWritableSourceId();
    appState.selectedWriteSourceId = fallback;
    return fallback;
  }

  function syncSticker(cardId, expectedTag) {
    const snap = normalizeTargetTagSnapshot(expectedTag);
    if (!snap) {
      showToast("缺少目标贴纸 UID，已中止同步以防误覆盖", true);
      return false;
    }
    const data = resolveWritePayload(cardId);
    if (!data?.ndefBase64) {
      showToast("对应来源卡片已不存在或无有效 NDEF 内容", true);
      return false;
    }
    appState.selectedWriteSourceId = cardId;
    appState.pendingStickerSync = { cardId, expectedTag: snap };
    if (landscapeMedia.matches) selectSplitTab("write", true, true);
    else selectTab("write", true, true);
    return true;
  }

  function maybeAutoArmWrite(forceArm = false) {
    if (!forceArm && !appState.userSettings.autoWrite) return;
    if (!hwState.nfcEnabled) return;
    if (!forceArm && hwState.activeHceId) return;

    if (appState.pendingStickerSync && (!appState.selectedWriteSourceId || appState.pendingStickerSync.cardId === appState.selectedWriteSourceId)) {
      const { cardId, expectedTag } = appState.pendingStickerSync;
      const data = resolveWritePayload(cardId);
      if (!data?.ndefBase64 || !expectedTag?.uid) {
        appState.pendingStickerSync = null;
        showToast("指定贴纸同步参数无效，已中止写入", true);
        return;
      }
      appState.selectedWriteSourceId = cardId;
      if (hwState.writeMode || writeSessionCtrl.isLocked()) {
        if (forceArm) {
          stopWriteModeSafely();
          beginWrite("write", data.ndefBase64, {
            sourceId: cardId,
            label: data.label,
            targetSnapshot: expectedTag,
            requireTarget: true,
          });
        }
        return;
      }
      beginWrite("write", data.ndefBase64, {
        sourceId: cardId,
        label: data.label,
        targetSnapshot: expectedTag,
        requireTarget: true,
      });
      return;
    }

    ensureWriteSourceSelected();
    const data = resolveWritePayload(appState.selectedWriteSourceId);
    if (!data?.ndefBase64) return;
    if (hwState.writeMode || writeSessionCtrl.isLocked()) {
      if (forceArm) {
        stopWriteModeSafely();
        beginWrite("batch", data.ndefBase64, {
          sourceId: appState.selectedWriteSourceId,
          label: data.label,
        });
      }
      return;
    }
    beginWrite("batch", data.ndefBase64, {
      sourceId: appState.selectedWriteSourceId,
      label: data.label,
    });
  }

  let writeWritableExpanded = false;
  let writeUnwritableExpanded = false;
  appState.scannedWriteDismissed = false;

  el("new-source").onclick = () => {
    if (sourcesLocked()) return;
    if (appState.scannedData) setScanPreviewCompact(true);
    if (landscapeMedia.matches) selectSplitTab("read", false);
    else selectTab("read", false);
    setTimeout(() => {
      el("card-name")?.focus?.();
    }, 160);
  };

  function resolveWritePayload(sourceId) {
    if (appState.writeDraft && sourceId === appState.writeDraft.id) return {label:appState.writeDraft.name, size:appState.writeDraft.size, ndefBase64:appState.writeDraft.ndefBase64};
    if (sourceId === "__scanned__" && !appState.scannedWriteDismissed && appState.scannedData?.hasNdef && appState.scannedData.ndefBase64) {
      const formName = (el("card-name")?.value || "").trim();
      const rawSum = isGlobalInfoHidden() ? "" : (appState.scannedData.summary || "").trim();
      const shortSum = rawSum.length > 36 ? rawSum.slice(0, 36) + "…" : rawSum;
      return {
        ndefBase64: appState.scannedData.ndefBase64,
        label: formName || shortSum || "临时卡片",
        size: base64ByteLength(appState.scannedData.ndefBase64),
      };
    }
    const card = appState.cards.find((c) => c.id === sourceId);
    if (card?.ndefBase64) {
      return {
        ndefBase64: card.ndefBase64,
        label: card.name,
        size: base64ByteLength(card.ndefBase64),
      };
    }
    return null;
  }

  function sourcesLocked() {
    return hwState.writeMode || writeSessionCtrl.isBusy();
  }

  function updateWriteUi() {
    const armed = hwState.writeMode;
    const activeSession = writeSessionCtrl.getActive();
    const resolved = resolveWritePayload(appState.selectedWriteSourceId);
    const op = hwState.writeLabel || activeSession?.operation || "";
    const title = el("write-radar-title"), note = el("write-radar-sub");
    const radar = el("write-radar");
    const cancelSyncBtn = el("write-cancel-sync");
    const settling = writeSessionCtrl.isSettling();
    const available = Boolean(resolved) || appState.cards.some((c) => Boolean(c.ndefBase64)) || (!appState.scannedWriteDismissed && Boolean(appState.scannedData?.hasNdef));
    const canToggle = armed || (!settling && Boolean(resolved) && hwState.nfcEnabled);

    if (radar) {
      radar.classList.toggle("is-scanning", armed);
      radar.setAttribute("aria-pressed", String(armed));
      radar.setAttribute("aria-disabled", String(!canToggle));
    }
    const locked = sourcesLocked();
    el("write-source-list").inert = locked;
    el("new-source").disabled = locked;
    el("write-format-btn").disabled = el("write-wipe-btn").disabled = locked || !hwState.nfcEnabled;

    const syncUid = appState.pendingStickerSync && appState.pendingStickerSync.cardId === appState.selectedWriteSourceId
      ? appState.pendingStickerSync.expectedTag?.uid
      : "";
    if (cancelSyncBtn) cancelSyncBtn.hidden = locked || !syncUid;

    if (!hwState.nfcEnabled) {
      title.textContent = "系统 NFC 未开启";
      note.textContent = "轻点顶部状态打开系统设置";
    } else if (armed) {
      const lockedLabel = activeSession?.label || resolved?.label || "";
      title.textContent = op === "format"
        ? "正在格式化 · 贴近空白标签"
        : op === "wipe"
          ? "正在清空 · 贴近目标标签"
          : (lockedLabel ? `正在写入 · ${lockedLabel}` : "正在写入");
      const activeIsTemp = activeSession?.sourceId === "__draft__" || activeSession?.sourceId === "__scanned__" ||
        (!activeSession?.sourceId && (appState.selectedWriteSourceId === "__draft__" || appState.selectedWriteSourceId === "__scanned__"));
      note.textContent = activeSession?.targetSnapshot?.uid
        ? (isGlobalInfoHidden() ? "仅写入指定贴纸，轻点停止"
          : `单次指定同步 · 仅写入标签 ${activeSession.targetSnapshot.uid}，轻点此处停止`)
        : op === "batch"
          ? "已锁定当前卡片，轻点此处停止写入"
          : (activeIsTemp && op !== "format" && op !== "wipe")
            ? "正在写入临时卡片（未保存至卡包），轻点此处停止"
            : "请保持贴合，轻点此处停止写入";
    } else {
      const selectedIsTemp = appState.selectedWriteSourceId === "__draft__" || appState.selectedWriteSourceId === "__scanned__";
      title.textContent = resolved ? `等待写入 · ${resolved.label}` : available ? "等待选择写入卡片" : "暂无可写入内容";
      note.textContent = settling
        ? "正在核对上次写入结果，请稍候…"
        : syncUid
        ? (isGlobalInfoHidden() ? "待同步至指定贴纸，轻点重试"
          : `待单次同步至标签 ${syncUid}（轻点此处重试）`)
        : resolved
          ? (selectedIsTemp ? "临时卡片（未保存至卡包）· 轻点开始写入" : "轻点开始写入，将标签靠近设备背面")
          : available
            ? "请在下方选择卡片，或点击「＋ 新建」前往读取页创建"
            : "点击「＋ 新建」前往读取页创建内容";
    }
  }

  function beginWrite(type, bytes, options = {}) {
    if (!bytes || !hwState.nfcEnabled) return false;
    if (hwState.writeMode || writeSessionCtrl.isLocked()) {
      const cur = writeSessionCtrl.getActive();
      showToast(cur?.label ? `正在写入「${cur.label}」，请先停止后再切换` : "正在写入中，请先停止当前写入", true);
      return false;
    }
    if (writeSessionCtrl.isSettling()) {
      showToast("正在核对上次写入结果，请稍候…", false);
      return false;
    }
    const resolved = (type === "batch" || type === "write") ? resolveWritePayload(options.sourceId || appState.selectedWriteSourceId) : null;
    const sourceId = options.sourceId ?? (resolved ? appState.selectedWriteSourceId : "");
    const label = options.label ?? (resolved?.label || "");
    const targetSnapshot = options.targetSnapshot ? normalizeTargetTagSnapshot(options.targetSnapshot) : null;
    if (options.requireTarget && (!targetSnapshot || typeof bridge?.startWriteModeWithGuard !== "function")) {
      showToast("无法锁定目标贴纸快照，已拒绝开始指定同步", true);
      return false;
    }

    appState.writeSessionCount = 0;
    el("write-result-bar").hidden = true;
    el("write-count-badge").hidden = true;
    el("write-radar").scrollIntoView({block:"center"});

    const startRes = writeSessionCtrl.start(
      { sourceId, label, ndefBase64: bytes, operation: type, targetSnapshot },
      (snap) => {
        const guardJson = snap.targetSnapshot ? JSON.stringify(snap.targetSnapshot) : "";
        if (typeof bridge?.startWriteModeWithGuard === "function") {
          return bridge.startWriteModeWithGuard(snap.ndefBase64, snap.operation, snap.sessionId, guardJson);
        }
        return bridge?.startWriteMode?.(snap.ndefBase64, snap.operation);
      }
    );
    if (!startRes.ok) {
      showToast("无法开始，请检查系统 NFC", true);
      updateWriteUi();
      return false;
    }
    updateWriteUi();
    return true;
  }

  function renderWriteSources() {
    const list = el("write-source-list");
    list.replaceChildren();

    const items = appState.writeDraft ? [appState.writeDraft] : [];
    const writable = appState.cards.filter(c => c.ndefBase64).length;
    const hasScannedTemp = !appState.scannedWriteDismissed && Boolean(appState.scannedData?.hasNdef && appState.scannedData.ndefBase64);
    const hasTempSource = Boolean(appState.writeDraft || hasScannedTemp);
    el("source-count").textContent = "卡包 " + appState.cards.length + " 张 · 可写入 " + writable + " 张" + (hasTempSource ? " · 含临时卡片" : "");
    if (hasScannedTemp) {
      const formName = (el("card-name")?.value || "").trim();
      items.push({
        id: "__scanned__",
        name: formName || "临时卡片",
        sub: appState.scannedData.summary || "原始 NDEF 数据",
        theme: "sage",
        bgImage: "",
        size: base64ByteLength(appState.scannedData.ndefBase64),
        writable: true,
      });
    }

    for (const card of appState.cards) {
      items.push({
        id: card.id,
        name: card.name,
        sub: card.ndefBase64 ? (isGlobalInfoHidden() ? "已隐藏内容" : card.summary || "NDEF 数据") : card.uid ? "仅卡号，无法写入普通贴纸" : "没有可写入的 NDEF 数据",
        theme: card.theme || "copper",
        bgImage: card.bgImage || "",
        size: base64ByteLength(card.ndefBase64),
        writable: Boolean(card.ndefBase64), uidOnly: Boolean(card.uid),
      });
    }

    // If previously selected card was deleted, clear selection
    if (appState.selectedWriteSourceId && !resolveWritePayload(appState.selectedWriteSourceId)) {
      appState.selectedWriteSourceId = "";
    }

    const writableItems = items.filter((it) => it.writable);

    // Auto-select the first writable card so Write tab & autoWrite are immediately ready
    if (!appState.selectedWriteSourceId && writableItems.length > 0) {
      appState.selectedWriteSourceId = writableItems[0].id;
    }
    const unwritableItems = items.filter((it) => !it.writable);

    const selectedWritableIdx = writableItems.findIndex((it) => it.id === appState.selectedWriteSourceId);
    if (selectedWritableIdx >= 3) writeWritableExpanded = true;

    const appendSourceItem = (it, targetContainer = list) => {
      const isTempItem = it.id === "__draft__" || it.id === "__scanned__";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "write-source-item"
        + (appState.selectedWriteSourceId === it.id ? " is-selected" : "")
        + (isTempItem ? " is-temp-source" : "");
      btn.disabled = !it.writable;
      btn.setAttribute("role","radio");
      btn.setAttribute("aria-checked",String(appState.selectedWriteSourceId === it.id));

      const swatch = document.createElement("div");
      swatch.className = "source-swatch";
      applyCardThemeVisual(swatch, it.theme);
      if (it.bgImage) {
        const img = document.createElement("img");
        img.src = bgUrlFor(it.bgImage);
        img.alt = "";
        img.draggable = false;
        swatch.append(img);
      }

      const body = document.createElement("div");
      body.className = "source-body";

      const titleRow = document.createElement("div");
      titleRow.className = "source-title-row";
      const nameWrap = document.createElement("span");
      nameWrap.className = "source-name-wrap";
      const nameSpan = document.createElement("span");
      nameSpan.className = "source-name";
      nameSpan.textContent = it.name;
      nameWrap.append(nameSpan);
      if (isTempItem) {
        const badge = document.createElement("span");
        badge.className = "source-temp-badge";
        badge.textContent = "临时";
        nameWrap.append(badge);
      }
      const metaSpan = document.createElement("span");
      metaSpan.className = "source-meta";
      metaSpan.textContent = it.writable ? `${it.size} B` : it.uidOnly ? "仅 UID" : "不可写";
      titleRow.append(nameWrap, metaSpan);

      const subSpan = document.createElement("span");
      subSpan.className = "source-sub";
      subSpan.textContent = (isTempItem && isGlobalInfoHidden()) ? "已隐藏内容" : it.sub;

      body.append(titleRow, subSpan);
      btn.append(swatch, body);

      let suppressClickUntil = 0;
      btn.addEventListener("click", () => {
        if (Date.now() < suppressClickUntil) { suppressClickUntil = 0; return; }
        if (writeSessionCtrl.isSettling()) return;
        if (hwState.writeMode || writeSessionCtrl.isLocked()) {
          const active = writeSessionCtrl.getActive();
          const msg = active?.label ? `正在写入「${active.label}」，请先停止后再切换卡片` : "正在写入中，请先停止后再切换卡片";
          const bar = el("write-result-bar");
          const msgEl = el("write-result-msg");
          if (bar && msgEl) {
            bar.hidden = false;
            msgEl.textContent = msg;
          }
          showToast(msg, true);
          return;
        }
        appState.selectedWriteSourceId = it.id;
        if (appState.pendingStickerSync && appState.pendingStickerSync.cardId !== it.id) appState.pendingStickerSync = null;
        el("write-result-bar").hidden = true;
        renderWriteSources();
        el("write-radar").scrollIntoView({block:"center"});
      });

      if (isTempItem) {
        const wrap = document.createElement("div");
        wrap.className = "swipe-row";
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "swipe-delete-btn";
        delBtn.textContent = "删除";
        const removeDraft = () => {
          if (sourcesLocked()) return;
          if (it.id === "__draft__") {
            appState.writeDraft = null;
          } else if (it.id === "__scanned__") {
            appState.scannedWriteDismissed = true;
          }
          if (appState.selectedWriteSourceId === it.id) appState.selectedWriteSourceId = "";
          renderWriteSources();
          showToast("已移除临时卡片");
        };
        delBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          removeDraft();
        });

        let pid = null, sx = 0, sy = 0, baseOffset = 0, curOffset = 0, swiping = false, wcTimer = null;
        const setX = (x, animate = false) => {
          curOffset = x;
          if (wcTimer) { clearTimeout(wcTimer); wcTimer = null; }
          btn.style.transition = animate ? "transform 200ms cubic-bezier(0.2, 0, 0, 1)" : "none";
          btn.style.transform = x ? `translate3d(${x}px, 0, 0)` : "";
          if (animate) {
            wcTimer = setTimeout(() => {
              wcTimer = null;
              if (!swiping) btn.style.willChange = "";
            }, 220);
          }
        };
        btn.addEventListener("pointerdown", (e) => {
          if (sourcesLocked() || (e.button && e.button !== 0)) return;
          pid = e.pointerId;
          sx = e.clientX;
          sy = e.clientY;
          baseOffset = curOffset;
          swiping = false;
        });
        btn.addEventListener("pointermove", (e) => {
          if (e.pointerId !== pid) return;
          const dx = e.clientX - sx;
          const dy = e.clientY - sy;
          if (!swiping) {
            if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { pid = null; return; }
            if (Math.abs(dx) < 8) return;
            swiping = true;
            btn.style.willChange = "transform";
            try { btn.setPointerCapture(pid); } catch (err) { logError("app", err); }
          }
          const next = Math.min(0, Math.max(-116, baseOffset + dx));
          setX(next, false);
        });
        const finishSwipe = (e) => {
          if (e.pointerId !== pid) return;
          pid = null;
          if (!swiping) return;
          suppressClickUntil = Date.now() + 260;
          swiping = false;
          if (e.type !== "pointerup" || sourcesLocked()) {
            setX(sourcesLocked() ? 0 : baseOffset, true);
            return;
          }
          if (curOffset <= -102) {
            if (wcTimer) { clearTimeout(wcTimer); wcTimer = null; }
            btn.style.willChange = "";
            removeDraft();
          } else if (curOffset <= -36) {
            setX(-80, true);
          } else {
            setX(0, true);
          }
        };
        btn.addEventListener("pointerup", finishSwipe);
        btn.addEventListener("pointercancel", finishSwipe);

        wrap.append(delBtn, btn);
        targetContainer.append(wrap);
      } else {
        targetContainer.append(btn);
      }
    };

    for (const it of writableItems.slice(0, 3)) appendSourceItem(it, list);

    if (writableItems.length > 3) {
      const restItems = writableItems.slice(3);
      const extraWrap = document.createElement("div");
      extraWrap.className = "write-fold-collapse" + (writeWritableExpanded ? "" : " is-collapsed");
      extraWrap.setAttribute("aria-hidden", String(!writeWritableExpanded));
      const extraInner = document.createElement("div");
      extraInner.className = "write-fold-inner";
      for (const it of restItems) appendSourceItem(it, extraInner);
      extraWrap.append(extraInner);
      list.append(extraWrap);

      const foldBtn = document.createElement("button");
      foldBtn.type = "button";
      foldBtn.className = "write-fold-btn" + (writeWritableExpanded ? " is-expanded" : "");
      foldBtn.setAttribute("aria-expanded", String(writeWritableExpanded));
      const labelSpan = document.createElement("span");
      labelSpan.textContent = writeWritableExpanded ? "收起部分可写卡片" : `展开其余 ${restItems.length} 张可写卡片`;
      const arrowSpan = document.createElement("span");
      arrowSpan.className = "write-fold-arrow";
      arrowSpan.setAttribute("aria-hidden", "true");
      arrowSpan.textContent = "▾";
      foldBtn.append(labelSpan, arrowSpan);
      foldBtn.addEventListener("click", () => {
        writeWritableExpanded = !writeWritableExpanded;
        extraWrap.classList.toggle("is-collapsed", !writeWritableExpanded);
        extraWrap.setAttribute("aria-hidden", String(!writeWritableExpanded));
        foldBtn.classList.toggle("is-expanded", writeWritableExpanded);
        foldBtn.setAttribute("aria-expanded", String(writeWritableExpanded));
        labelSpan.textContent = writeWritableExpanded ? "收起部分可写卡片" : `展开其余 ${restItems.length} 张可写卡片`;
        emitHaptic?.(false);
      });
      list.append(foldBtn);
    }

    if (unwritableItems.length > 0) {
      const foldBtn = document.createElement("button");
      foldBtn.type = "button";
      foldBtn.className = "write-fold-btn" + (writeUnwritableExpanded ? " is-expanded" : "");
      foldBtn.setAttribute("aria-expanded", String(writeUnwritableExpanded));
      const labelSpan = document.createElement("span");
      labelSpan.textContent = `不支持写入的卡片（${unwritableItems.length} 张）`;
      const rightSpan = document.createElement("span");
      rightSpan.className = "write-fold-right";
      const stateSpan = document.createElement("span");
      stateSpan.textContent = writeUnwritableExpanded ? "收起" : "展开";
      const arrowSpan = document.createElement("span");
      arrowSpan.className = "write-fold-arrow";
      arrowSpan.setAttribute("aria-hidden", "true");
      arrowSpan.textContent = "▾";
      rightSpan.append(stateSpan, arrowSpan);
      foldBtn.append(labelSpan, rightSpan);

      const unwritableWrap = document.createElement("div");
      unwritableWrap.className = "write-fold-collapse" + (writeUnwritableExpanded ? "" : " is-collapsed");
      unwritableWrap.setAttribute("aria-hidden", String(!writeUnwritableExpanded));
      const unwritableInner = document.createElement("div");
      unwritableInner.className = "write-fold-inner";
      for (const it of unwritableItems) appendSourceItem(it, unwritableInner);
      unwritableWrap.append(unwritableInner);

      foldBtn.addEventListener("click", () => {
        writeUnwritableExpanded = !writeUnwritableExpanded;
        unwritableWrap.classList.toggle("is-collapsed", !writeUnwritableExpanded);
        unwritableWrap.setAttribute("aria-hidden", String(!writeUnwritableExpanded));
        foldBtn.classList.toggle("is-expanded", writeUnwritableExpanded);
        foldBtn.setAttribute("aria-expanded", String(writeUnwritableExpanded));
        stateSpan.textContent = writeUnwritableExpanded ? "收起" : "展开";
        emitHaptic?.(false);
      });
      list.append(foldBtn, unwritableWrap);
    }

    updateWriteUi();
  }

  function stopWriteModeSafely({ clearPendingSync = false } = {}) {
    if (clearPendingSync) appState.pendingStickerSync = null;
    const wasActive = Boolean(hwState.writeMode || writeSessionCtrl.isBusy());
    writeSessionCtrl.stop();
    hwState.writeMode = false;
    hwState.writeLabel = "";
    if (wasActive) updateWriteUi();
    try { bridge?.stopWriteMode?.(); } catch (err) { logError("write.stop", err); }
  }

  function toggleWriteMode() {
    if (!hwState.nfcEnabled) {
      showToast("请先开启系统 NFC", true);
      bridge?.openNfcSettings?.();
      return;
    }
    if (hwState.writeMode || writeSessionCtrl.isLocked()) {
      stopWriteModeSafely({ clearPendingSync: true });
      emitHaptic(false);
      return;
    }
    if (writeSessionCtrl.isSettling()) {
      showToast("正在核对上次写入结果，请稍候…", false);
      return;
    }
    if (appState.pendingStickerSync && appState.pendingStickerSync.cardId === appState.selectedWriteSourceId) {
      const data = resolveWritePayload(appState.pendingStickerSync.cardId);
      if (!data?.ndefBase64) {
        showToast("同步来源卡片已失效，请重新选择", true);
        appState.pendingStickerSync = null;
        updateWriteUi();
        return;
      }
      emitHaptic(false);
      beginWrite("write", data.ndefBase64, {
        sourceId: appState.pendingStickerSync.cardId,
        label: data.label,
        targetSnapshot: appState.pendingStickerSync.expectedTag,
        requireTarget: true,
      });
      return;
    }
    appState.pendingStickerSync = null;
    ensureWriteSourceSelected();
    const data = resolveWritePayload(appState.selectedWriteSourceId);
    if (data) {
      emitHaptic(false);
      beginWrite("batch", data.ndefBase64, {
        sourceId: appState.selectedWriteSourceId,
        label: data.label,
      });
    }
  }

  el("write-radar")?.addEventListener("click", (e) => {
    if (e.target.closest("#write-cancel-sync")) return;
    if (el("write-radar")?.getAttribute("aria-disabled") === "true") return;
    toggleWriteMode();
  });
  el("write-radar")?.addEventListener("keydown", (e) => {
    if (e.target !== e.currentTarget || e.repeat) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (el("write-radar")?.getAttribute("aria-disabled") !== "true") toggleWriteMode();
    }
  });
  el("write-cancel-sync")?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (sourcesLocked()) return;
    appState.pendingStickerSync = null;
    updateWriteUi();
    showToast("已退出单次指定同步", false);
  });

  function maintainTag(type) {
    getProToolsCtrl()?.closeToolSheet?.();
    const format = type === "format";
    confirmTask(format ? "格式化空白贴纸" : "清空贴纸内容",
      format ? "仅用于未初始化的空白贴纸。格式化可能覆盖原有数据，已支持 NDEF 的贴纸会跳过。" :
      "将用空记录覆盖现有 NDEF 内容，无法撤销。不会修改 UID。",
      format ? "准备格式化" : "准备清空", () => beginWrite(type, bridge?.encodeNdef("empty", "", "")));
  }
  el("write-format-btn").onclick = () => maintainTag("format");
  el("write-wipe-btn").onclick = () => maintainTag("wipe");

  return {
    getFirstWritableSourceId,
    ensureWriteSourceSelected,
    syncSticker,
    maybeAutoArmWrite,
    resolveWritePayload,
    updateWriteUi,
    beginWrite,
    renderWriteSources,
    stopWriteModeSafely,
    toggleWriteMode,
    maintainTag,
  };
}
