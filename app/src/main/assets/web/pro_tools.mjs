/**
 * pro_tools.mjs — Lean NFCVault X Pro Tools Hub & Coordinator (v3.1.0 build 349).
 * Unidirectional DAG Level 3 (under app.mjs): wires pro_transit, pro_scenes, pro_hardware,
 * pro_batch, pro_automation and re-exports pure helpers from pro_pure.mjs.
 */
import { bridge, hwState, registerVaultEvents } from "./nfc.mjs";
import { logError, matchesUnavailableScope, readJsonPref, setStatusLine, writeJsonPref } from "./storage.mjs";
import {
  generateCardId,
  getDefaultCardColor,
  getDefaultCardPattern,
  hasExplicitDefaultCardColor,
} from "./app_state.mjs";
import {
  SERIAL_MAX_ITEMS,
  PAYMENT_PROVIDER_CONFIG,
  buildSerialQueueSpec,
  createSerialQueueState,
  summarizeSerialQueue,
  transitionSerialQueue,
  buildStickerAssetMetaHtml,
  isUnsafeWebOrActionUrl,
  ethToWeiString,
  buildPaymentLinkUri,
  buildQuickLinkUri,
  buildIceRecords,
  buildFilamentTagPayload,
  parseCsvBatchLines,
  serializeCsvBatchLines,
} from "./pro_pure.mjs";
import { createProTransitController } from "./pro_transit.mjs";
import { createProScenesController } from "./pro_scenes.mjs";
import { createProHardwareController } from "./pro_hardware.mjs";
import { createProBatchController } from "./pro_batch.mjs";
import { createProAutomationController } from "./pro_automation.mjs";

export {
  SERIAL_MAX_ITEMS,
  PAYMENT_PROVIDER_CONFIG,
  buildSerialQueueSpec,
  createSerialQueueState,
  summarizeSerialQueue,
  transitionSerialQueue,
  buildStickerAssetMetaHtml,
  isUnsafeWebOrActionUrl,
  ethToWeiString,
  buildPaymentLinkUri,
  buildQuickLinkUri,
  buildIceRecords,
  buildFilamentTagPayload,
  parseCsvBatchLines,
  serializeCsvBatchLines,
};

const TOOL_TITLES = {
  "music-tpl": "影音链接",
  "app-launch": "App 快捷启动",
  "car-nav": "车载导航贴纸",
  "bt-oob": "蓝牙配对",
  "vcard-wifi": "HCE 临时广播",
  "move-car": "电话 / 短信",
  "smart-home": "智能家居 / 快捷指令",
  "multi-ndef": "多记录复合卡",
  "ntag-pwd": "NTAG 密码保护",
  lock: "永久只读锁定",
  assets: "已写贴纸资产",
  m1: "M1 卡工具",
  "uid-auto": "UID 触发规则",
  checkup: "标签体检与探测",
  "batch-serial": "批量编号写入",
  "auto-task": "组合自动化任务",
  "root-status": "Root 与射频状态",
  "geek-hce": "HCE 抓包与自定义 APDU",
  "erase-tag": "擦除与格式化标签",
  "pay-link": "付款链接",
  "quick-link": "搜索 / 社媒",
  "ice-card": "紧急信息",
  "print-tag": "3D 打印耗材",
  "geek-ntag": "NTAG 底层内存页",
  "geek-apdu": "Raw APDU / NfcA 调试",
};

const CLEARABLE_TOOLS = new Set([
  "music-tpl", "app-launch", "car-nav", "bt-oob", "vcard-wifi", "move-car",
  "smart-home", "multi-ndef", "ntag-pwd", "m1", "uid-auto", "batch-serial",
  "auto-task", "pay-link", "quick-link", "ice-card", "print-tag",
]);

export function createProToolsController(ctx) {
  const {
    el,
    rootEl,
    showToast,
    confirmTask,
    getCards,
    commitCards,
    renderWallet,
    renderWriteSources,
    openDetail,
    onFillTransitToForm,
    selectWriteWithCard,
    syncSticker,
    triggerCardLocalById,
    stopLabTools,
    clearLabTemplateForm,
    shouldRememberTemplateDraft,
    onInlineFormMutated,
    setFormStatus,
    getActiveNameInput,
    emitHaptic,
    syncBackInterceptor,
    syncPageScrollLock,
    dismissTask,
    stopWriteAndScanBeforeTools,
    onOpenRootStatus,
    applyCustomRootRf,
    isReadPanelActive,
  } = ctx;

  let activeProTool = "";
  let activeProSessionId = "";
  let proSessionSeq = 0;
  let serialActive = false;
  let toolSheetOpen = false;
  let currentToolKey = "";

  const sub = {
    transit: null,
    scenes: null,
    hardware: null,
    batch: null,
    automation: null,
  };

  function loadJson(key, fallback) {
    return readJsonPref(key, fallback);
  }

  function saveJson(key, value) {
    writeJsonPref(key, value);
  }

  function setStatus(id, text, state = "") {
    setStatusLine(el(id), text, state);
  }

  function syncProButtons() {
    const map = [
      ["ntag-pwd-set-btn", "ntag_set_pwd", "设置保护", "等待贴卡…"],
      ["ntag-pwd-clear-btn", "ntag_clear_pwd", "解除保护", "等待贴卡…"],
      ["ntag-pwd-verify-btn", "ntag_verify_pwd", "验证密码", "等待贴卡…"],
      ["ntag-dump-btn", "ntag_dump", "读取全部内存页", "等待贴卡…"],
      ["ntag-write-page-btn", "ntag_write_page", "写入单页", "等待贴卡…"],
      ["ntag-write-bin-btn", "ntag_write_dump", "安全回写用户页", "等待贴卡…"],
      ["m1-read-btn", "m1_read", "贴卡解密读取", "等待 M1 卡…"],
      ["m1-cuid-btn", "m1_write_cuid", "写入 0 块 UID", "等待 CUID 卡…"],
      ["m1-write-dump-btn", "m1_write_dump", "写入已载入 Dump", "等待目标卡…"],
      ["apdu-run-btn", "raw_apdu", "贴卡发送指令", "等待贴卡…"],
      ["uid-auto-listen-btn", "uid_auto", "开启 UID 触发监听", "监听中（再点停止）"],
      ["checkup-run-btn", "tag_checkup", "贴卡体检", "等待贴卡…"],
    ];
    for (const [id, tool, idleLabel, busyLabel] of map) {
      const btn = el(id);
      if (!btn) continue;
      const on = activeProTool === tool;
      btn.classList.toggle("is-scanning", on);
      btn.textContent = on ? busyLabel : idleLabel;
    }
  }

  function stopProTools(silent = false) {
    if (serialActive) sub.batch?.stopBatchSerial?.(silent);
    if (!activeProTool) return;
    activeProTool = "";
    activeProSessionId = "";
    try { bridge?.stopProTool?.(); } catch (err) { logError("pro.stop", err); }
    syncProButtons();
    if (!silent) showToast("已停止当前专业工具", false);
  }

  function armProTool(toolName, params, statusElId, promptText) {
    if (!hwState.nfcEnabled) {
      showToast("请先开启系统 NFC", true);
      bridge?.openNfcSettings?.();
      return false;
    }
    if (activeProTool === toolName) {
      stopProTools(false);
      if (statusElId) setStatus(statusElId, "已停止等待贴卡");
      return false;
    }
    stopWriteAndScanBeforeTools?.();
    stopLabTools?.(true);
    if (serialActive) sub.batch?.stopBatchSerial?.(true);
    const sid = `pro_${++proSessionSeq}_${Date.now().toString(36)}`;
    const payloadParams = { ...(params || {}), proSessionId: sid };
    const started = Boolean(bridge?.startProTool?.(toolName, JSON.stringify(payloadParams)));
    if (!started) {
      showToast("无法开启工具模式，请检查系统 NFC 状态", true);
      return false;
    }
    activeProTool = toolName;
    activeProSessionId = sid;
    syncProButtons();
    if (statusElId) setStatus(statusElId, promptText, "waiting");
    emitHaptic?.(false);
    return true;
  }

  function makeCardShell({ name, kind = "url", summary, payloadText, ndefBase64 = "", uid = "", sak = "", atqa = "", ats = "", btMac = "", btName = "", aarPkg = "", multiRecords: recs = null, autoSteps: steps = null, theme = "glacier" }) {
    return {
      id: generateCardId(),
      name: String(name || "NFC 卡片").trim().slice(0, 48),
      kind,
      summary: String(summary || "").trim().slice(0, 140),
      payloadText: String(payloadText || "").trim(),
      wifiPass: "",
      uid: String(uid || "").trim(),
      sak: String(sak || "").trim(),
      atqa: String(atqa || "").trim(),
      ats: String(ats || "").trim(),
      btMac: String(btMac || "").trim(),
      btName: String(btName || "").trim(),
      aarPkg: String(aarPkg || "").trim(),
      multiRecords: recs,
      autoSteps: steps,
      ndefBase64,
      theme: hasExplicitDefaultCardColor() ? getDefaultCardColor() : theme,
      pattern: getDefaultCardPattern(),
      bgImage: "",
      bgStyle: null,
      hideInfo: false,
      group: "",
      pinned: false,
      useCount: 0,
      lastUsedAt: 0,
      createdAt: Date.now(),
    };
  }

  function clearToolPaneInputs(toolKey) {
    if (!toolKey) return;
    if (toolKey === "music-tpl") {
      clearLabTemplateForm?.("music-tpl");
      return;
    }
    if (toolKey === "vcard-wifi") {
      for (const id of ["lab-vc-name", "lab-vc-phone", "lab-vc-email", "lab-vc-url", "lab-wf-ssid", "lab-wf-pass"]) {
        if (el(id)) el(id).value = "";
      }
      return;
    }
    if (toolKey === "batch-serial") {
      sub.batch?.clearBatchInputs?.();
      return;
    }
    if (sub.scenes?.clearSceneInputs?.(toolKey)) return;
    if (sub.hardware?.clearHardwareInputs?.(toolKey)) return;
    sub.automation?.clearAutomationInputs?.(toolKey);
  }

  function saveGeneratedCard(card, goWrite, sourceToolKey = "") {
    if (!card || (!card.ndefBase64 && card.kind !== "uid")) {
      showToast("NDEF 编码失败，请检查输入内容", true);
      return;
    }
    const ok = commitCards((draft) => {
      draft.unshift(card);
      return draft;
    });
    if (!ok) return;
    renderWallet();
    renderWriteSources();
    if (sourceToolKey && !shouldRememberTemplateDraft?.()) {
      clearToolPaneInputs(sourceToolKey);
    }
    closeToolSheet();
    if (goWrite) {
      openDetail?.(null);
      selectWriteWithCard(card.id);
      showToast(`已创建「${card.name}」，将贴纸贴近背面即可写入`, false);
    } else {
      showToast(`已保存「${card.name}」到卡包`, false);
    }
  }

  function openToolSheet(toolKey) {
    const sheetEl = el("tool-sheet");
    const backdropEl = el("tool-backdrop");
    if (!sheetEl || !backdropEl) return;
    stopWriteAndScanBeforeTools?.();
    stopLabTools?.(true);
    stopProTools(true);
    currentToolKey = toolKey;
    toolSheetOpen = true;
    const titleEl = el("tool-sheet-title");
    if (titleEl) titleEl.textContent = TOOL_TITLES[toolKey] || "NFC 工具";
    const clearBtn = el("tool-sheet-clear");
    if (clearBtn) clearBtn.hidden = !CLEARABLE_TOOLS.has(toolKey);
    for (const pane of sheetEl.querySelectorAll(".tool-pane[data-tool-pane]")) {
      pane.hidden = pane.dataset.toolPane !== toolKey;
    }
    if (toolKey === "assets") sub.automation?.renderStickerAssets?.();
    if (toolKey === "uid-auto") sub.automation?.renderUidAutoRules?.();
    if (toolKey === "geek-hce") sub.automation?.refreshHceDebugUi?.();
    if (toolKey === "m1") sub.hardware?.loadM1Dict?.();
    if (toolKey === "root-status") onOpenRootStatus?.();
    if (el("tool-sheet")) el("tool-sheet").scrollTop = 0;
    backdropEl.classList.add("is-open");
    backdropEl.setAttribute("aria-hidden", "false");
    sheetEl.classList.add("is-open");
    sheetEl.setAttribute("aria-hidden", "false");
    emitHaptic?.(false);
    syncBackInterceptor?.();
    syncPageScrollLock?.();
  }

  function closeToolSheet() {
    if (!toolSheetOpen) return;
    dismissTask?.();
    toolSheetOpen = false;
    currentToolKey = "";
    sub.automation?.resetMultiEditorState?.();
    stopLabTools?.(true);
    stopProTools(true);
    const sheetEl = el("tool-sheet");
    const backdropEl = el("tool-backdrop");
    backdropEl?.classList.remove("is-open");
    backdropEl?.setAttribute("aria-hidden", "true");
    sheetEl?.classList.remove("is-open");
    sheetEl?.setAttribute("aria-hidden", "true");
    syncBackInterceptor?.();
    syncPageScrollLock?.();
  }

  el("tool-backdrop")?.addEventListener("click", closeToolSheet);
  el("tool-sheet-close")?.addEventListener("click", closeToolSheet);
  el("tool-sheet-clear")?.addEventListener("click", () => {
    if (!currentToolKey) return;
    clearToolPaneInputs(currentToolKey);
    emitHaptic?.(false);
    showToast("已清空当前表单", false);
  });

  document.addEventListener("click", (e) => {
    const trigger = e.target.closest("[data-open-tool]");
    if (!trigger) return;
    openToolSheet(trigger.dataset.openTool);
  });

  function switchAdvTab(target) {
    stopLabTools?.(true);
    stopProTools(true);
    if (target !== "query") {
      sub.transit?.clearTransitQueryUi?.();
    }
    if (target === "geek") sub.automation?.refreshHceDebugUi?.();
    if (target && target !== "query") {
      requestAnimationFrame(() => {
        const heading = document.querySelector(`#detail-3 [data-tool-group="${target}"]`);
        const head = document.querySelector("#settings-sheet .sheet-head");
        if (!heading || !head || heading.closest("[hidden]")) return;
        heading.style.scrollMarginTop = Math.ceil(head.getBoundingClientRect().height + 32) + "px";
        heading.scrollIntoView({ block: "start", behavior: "auto" });
      });
    }
  }

  // --- Wire all 5 domain sub-controllers (unidirectional ctx injection) ---
  sub.transit = createProTransitController({
    el,
    showToast,
    emitHaptic,
    onFillTransitToForm,
  });

  sub.scenes = createProScenesController({
    el,
    showToast,
    setFormStatus,
    getActiveNameInput,
    emitHaptic,
    makeCardShell,
    onInlineFormMutated,
  });

  sub.automation = createProAutomationController({
    el,
    showToast,
    getCards,
    commitCards,
    renderWallet,
    renderWriteSources,
    openDetail,
    selectWriteWithCard,
    syncSticker,
    triggerCardLocalById,
    setStatus,
    armProTool,
    makeCardShell,
    saveGeneratedCard,
    openToolSheet,
    closeToolSheet,
    loadJson,
    saveJson,
  });

  sub.hardware = createProHardwareController({
    el,
    showToast,
    confirmTask,
    emitHaptic,
    setStatus,
    armProTool,
    getActiveProTool: () => activeProTool,
    lookupStickerAsset: (uid, liveInfo) => sub.automation?.lookupStickerAsset?.(uid, liveInfo) || null,
    makeCardShell,
    saveGeneratedCard,
    applyCustomRootRf,
  });

  sub.batch = createProBatchController({
    el,
    showToast,
    confirmTask,
    emitHaptic,
    setStatus,
    stopProTools,
    stopLabTools,
    stopWriteAndScanBeforeTools,
    recordStickerOutcome: (...args) => sub.automation?.recordStickerOutcome?.(...args),
    setSerialActive: (on) => { serialActive = Boolean(on); },
  });

  registerVaultEvents({
    onProToolResult(res) {
      if (!activeProTool) return;
      const resSid = String(res?.proSessionId || "");
      if (activeProSessionId && resSid !== activeProSessionId) return;
      if (res?.tool && res.tool !== activeProTool) return;
      const tool = res?.tool || activeProTool;
      activeProTool = "";
      activeProSessionId = "";
      syncProButtons();
      const ok = Boolean(res?.ok);
      const msg = res?.message || (ok ? "操作成功" : "操作失败");

      if (tool === "ntag_set_pwd" || tool === "ntag_clear_pwd" || tool === "ntag_verify_pwd") {
        setStatus("ntag-pwd-status", msg, ok ? "ok" : "error");
      } else if (tool === "ntag_dump") {
        setStatus("ntag-page-status", msg, ok ? "ok" : "error");
        if (ok || (res?.partial && Array.isArray(res?.pages))) sub.hardware?.renderNtagPages?.(res);
      } else if (tool === "ntag_write_page" || tool === "ntag_write_dump") {
        setStatus("ntag-page-status", msg, ok ? "ok" : "error");
        if (ok && res?.uid) {
          sub.automation?.recordStickerOutcome?.({ uid: res.uid, ok: false, written: true, verified: false }, tool);
        }
      } else if (tool === "m1_read") {
        setStatus("m1-status", msg, ok ? "ok" : "error");
        if (ok || (res?.partial && Array.isArray(res?.sectors))) sub.hardware?.renderM1Result?.(res);
      } else if (tool === "m1_write_cuid" || tool === "m1_write_dump") {
        setStatus("m1-status", msg, ok ? "ok" : "error");
      } else if (tool === "raw_apdu") {
        setStatus("apdu-status", msg, ok ? "ok" : "error");
        if (ok || (Array.isArray(res?.results) && res.results.length > 0)) sub.hardware?.renderRawApduResult?.(res);
      } else if (tool === "tag_checkup") {
        if (ok) {
          setStatus("checkup-status", msg, "ok");
          sub.hardware?.renderCheckupResult?.(res);
        } else {
          sub.hardware?.clearCheckupResult?.();
          setStatus("checkup-status", msg, "error");
        }
      }
      if (!ok) showToast(msg, true);
    },

    onUidAutoTag(info) { sub.automation?.handleUidAutoTag?.(info); },
    onM1KeyDictFile(res) { sub.hardware?.handleM1KeyDictFile?.(res); },
    onAutomationResult(res) {
      if (!res) return;
      const msg = res.message || (res.ok ? "组合任务已执行" : "组合任务执行受限");
      const readPanelActive = Boolean(isReadPanelActive?.());
      if (readPanelActive) {
        setFormStatus?.(msg, !res.ok);
      } else if (!res.ok && !res.cancelled) {
        const tip = el("wallet-tip");
        if (tip && tip.hidden) {
          tip.hidden = false;
          tip.textContent = msg;
          setTimeout(() => { if (tip.textContent === msg) { tip.hidden = true; tip.textContent = ""; } }, 5000);
        }
      }
      showToast(msg, !res.ok);
    },
    onMfdFile(res) { sub.hardware?.handleMfdFile?.(res); },
    onNtagBinFile(res) { sub.hardware?.handleNtagBinFile?.(res); },
    onSerialCsvFile(res) { sub.batch?.handleSerialCsvFile?.(res); },
    onApduPacket(pkt) { sub.automation?.handleApduPacket?.(pkt); },
  });

  function handleReaderUnavailable(info) {
    let handled = Boolean(sub.batch?.handleReaderUnavailable?.(info));
    if (activeProTool) {
      const matchesPro = matchesUnavailableScope(info, {
        modes: ["pro", "pro_tool"],
        sessionKey: "proSessionId",
        activeSessionId: activeProSessionId,
      });
      if (matchesPro) {
        const failedTool = activeProTool;
        activeProTool = "";
        activeProSessionId = "";
        syncProButtons();
        const statusMap = {
          tag_checkup: "checkup-status",
          ntag_set_pwd: "ntag-pwd-status",
          ntag_clear_pwd: "ntag-pwd-status",
          ntag_verify_pwd: "ntag-pwd-status",
          ntag_dump: "ntag-page-status",
          ntag_write_page: "ntag-page-status",
          ntag_write_dump: "ntag-page-status",
          m1_read: "m1-status",
          m1_write_cuid: "m1-status",
          m1_write_dump: "m1-status",
          raw_apdu: "apdu-status",
          uid_auto: "uid-auto-status",
        };
        const stId = statusMap[failedTool];
        if (stId) setStatus(stId, "NFC 读卡器启动失败，请检查系统 NFC 后重试", "error");
        handled = true;
      }
    }
    return handled;
  }

  return {
    stopProTools,
    handleReaderUnavailable,
    buildInlineSceneCard: (k, name) => sub.scenes?.buildInlineSceneCard?.(k, name) ?? null,
    hasInlineSceneInput: (k) => Boolean(sub.scenes?.hasInlineSceneInput?.(k)),
    clearToolPaneInputs,
    applySceneGridExpanded: (exp, persist) => sub.scenes?.applySceneGridExpanded?.(exp, persist),
    getMoveMode: () => sub.scenes?.getMoveMode?.() || "tel",
    getHomeMode: () => sub.scenes?.getHomeMode?.() || "shortcut",
    getNavApp: () => sub.scenes?.getNavApp?.() || "amap",
    getQuickLinkMode: () => sub.scenes?.getQuickLinkMode?.() || "search",
    hasAutoSteps: () => Boolean(sub.scenes?.hasAutoSteps?.()),
    captureSceneSnapshot: () => sub.scenes?.captureSceneSnapshot?.() || null,
    restoreSceneSnapshot: (snap) => sub.scenes?.restoreSceneSnapshot?.(snap),
    hydrateSceneForCard: (k, card, model) => sub.scenes?.hydrateSceneForCard?.(k, card, model),
    captureSceneDataForKey: (k) => sub.scenes?.captureSceneDataForKey?.(k) || null,
    getAutoSteps: () => sub.scenes?.getAutoSteps?.() || [],
    openToolSheet,
    handleBatchSerialTagWritten: (res) => sub.batch?.handleBatchSerialTagWritten?.(res),
    stopBatchSerial: (silent) => sub.batch?.stopBatchSerial?.(silent),
    openMultiEditorForCard: (card) => sub.automation?.openMultiEditorForCard?.(card),
    closeToolSheet,
    isToolSheetOpen: () => toolSheetOpen,
    switchAdvTab,
    renderReadTransitCard: (res) => sub.transit?.renderReadTransitCard?.(res),
    buildTransitCardName: (res) => sub.transit?.buildTransitCardName?.(res) || "智能卡",
    clearTransitQueryUi: () => sub.transit?.clearTransitQueryUi?.(),
    recordStickerOutcome: (...args) => sub.automation?.recordStickerOutcome?.(...args),
    lookupStickerAsset: (uid, live) => sub.automation?.lookupStickerAsset?.(uid, live) || null,
    renderStickerAssets: () => sub.automation?.renderStickerAssets?.(),
    refreshHceDebugUi: () => sub.automation?.refreshHceDebugUi?.(),
  };
}
