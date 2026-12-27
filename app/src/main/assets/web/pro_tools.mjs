/**
 * pro_tools.mjs — NFCVault X v3.0.0 专业 NFC 工具套件与 8 项高频场景模板
 */

import { bridge, hwState, registerVaultEvents } from "./nfc.mjs";
import { logError } from "./storage.mjs";

const ASSET_TRACK_KEY = "nfcvault-sticker-assets-v1";
const UID_AUTO_KEY = "nfcvault-uid-automation-v1";
const SCENE_EXPANDED_KEY = "nfcvault-scene-expanded";

const TOOL_TITLES = {
  "music-tpl": "音乐唱片 / 社交链接",
  "app-launch": "App 快捷启动",
  "car-nav": "车载导航贴纸",
  "bt-oob": "蓝牙一碰直连",
  "vcard-wifi": "电子名片 / 访客 Wi-Fi",
  "move-car": "电话 / 短信",
  "smart-home": "智能家居 / 快捷指令",
  "multi-ndef": "多记录复合卡",
  clone: "一碰克隆贴纸",
  "ntag-pwd": "NTAG 密码保护",
  lock: "永久只读锁定",
  assets: "已写贴纸资产",
  m1: "M1 & CUID 写卡",
  "uid-auto": "废卡 UID 自动化",
};

const CLEARABLE_TOOLS = new Set([
  "music-tpl",
  "app-launch",
  "car-nav",
  "bt-oob",
  "vcard-wifi",
  "move-car",
  "smart-home",
  "multi-ndef",
  "ntag-pwd",
  "m1",
  "uid-auto",
]);

const APP_LAUNCH_PRESETS = {
  alipay_scan: { name: "支付宝扫一扫", uri: "alipays://platformapi/startapp?saId=10000007", pkg: "com.eg.android.AlipayGphone", theme: "alipay" },
  alipay_pay:  { name: "支付宝付款码", uri: "alipays://platformapi/startapp?saId=20000056", pkg: "com.eg.android.AlipayGphone", theme: "alipay" },
  alipay_bus:  { name: "支付宝乘车码", uri: "alipays://platformapi/startapp?saId=200011235", pkg: "com.eg.android.AlipayGphone", theme: "alipay" },
  alipay_recv: { name: "支付宝收款码", uri: "alipays://platformapi/startapp?saId=20000123", pkg: "com.eg.android.AlipayGphone", theme: "alipay" },
  wechat_scan: { name: "微信扫一扫",   uri: "weixin://scanqrcode", pkg: "com.tencent.mm", theme: "wechat" },
};

function simpleHash(str) {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function normalizeUid(uid) {
  return String(uid || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase().replace(/(..)(?=.)/g, "$1:");
}

function fmtShortTime(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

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
    openAdvSection,
    selectWriteWithCard,
    syncSticker,
    triggerCardLocalById,
    stopLabTools,
    clearLabTemplateForm,
    clearLabInspectResult,
    shouldRememberTemplateDraft,
    emitHaptic,
    syncBackInterceptor,
    syncPageScrollLock,
  } = ctx;

  let activeProTool = "";
  let toolSheetOpen = false;
  let currentToolKey = "";
  let editingMultiCardId = "";
  let navAppKey = "amap_web";
  let moveModeKey = "tel";
  let homeModeKey = "shortcut";
  let appPresetKey = "";
  let lastM1DumpB64 = "";
  let lastM1Uid = "";
  let lastM1Meta = null;
  let lastNtagPages = [];
  let multiRecords = [
    { type: "url", value1: "", value2: "", value3: "", value4: "" },
  ];
  let apduLogs = [];
  let customApduRules = [];
  let customHceAids = [];
  let stickerAssets = loadJson(ASSET_TRACK_KEY, {});
  let uidAutoRules = loadJson(UID_AUTO_KEY, []);

  const transitViews = {
    rt: { data: null, revealed: false, logsExpanded: false },
    transit: { data: null, revealed: false, logsExpanded: false },
  };

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (raw) return JSON.parse(raw);
    } catch {}
    return fallback;
  }

  function saveJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
      logError("pro.saveJson", err);
    }
  }

  function setStatus(id, text, state = "") {
    const node = el(id);
    if (!node) return;
    node.hidden = !text;
    node.textContent = text || "";
    node.classList.toggle("is-error", state === "error");
    node.classList.toggle("is-ok", state === "ok");
  }

  function stopProTools(silent = false) {
    const prev = activeProTool;
    activeProTool = "";
    if (prev) {
      try { bridge?.stopProTool?.(); } catch (err) { logError("pro.stop", err); }
    }
    syncProButtons();
    if (!silent && prev) showToast("已停止当前 NFC 工具", false);
  }

  function armProTool(toolName, params, statusElId, promptText) {
    if (activeProTool === toolName) {
      stopProTools(true);
      if (statusElId) setStatus(statusElId, "");
      return;
    }
    if (!hwState.nfcEnabled) return showToast("请先开启系统 NFC", true);
    stopLabTools?.(true);
    stopProTools(true);
    const ok = bridge?.startProTool?.(toolName, JSON.stringify(params || {}));
    if (!ok) {
      showToast("无法启动 NFC 工具，请检查系统 NFC", true);
      return;
    }
    activeProTool = toolName;
    syncProButtons();
    if (statusElId) setStatus(statusElId, promptText, "ok");
    emitHaptic?.(false);
  }

  function syncProButtons() {
    const map = [
      ["ntag-pwd-set-btn", "ntag_set_pwd", "设置保护", "取消等待"],
      ["ntag-pwd-verify-btn", "ntag_verify_pwd", "验证密码", "取消等待"],
      ["ntag-pwd-clear-btn", "ntag_clear_pwd", "解除保护", "取消等待"],
      ["ntag-dump-btn", "ntag_dump", "读取全部页", "停止读取"],
      ["ntag-write-page-btn", "ntag_write_page", "写入该页", "取消写入"],
      ["m1-read-btn", "m1_read", "读取 M1 扇区", "取消读取"],
      ["m1-cuid-btn", "m1_write_cuid", "写入 CUID 0块", "取消写入"],
      ["m1-write-dump-btn", "m1_write_dump", "回写整卡", "取消写入"],
      ["transit-read-btn", "transit_read", "贴卡查询", "取消查询"],
      ["apdu-run-btn", "raw_apdu", "贴卡执行脚本", "取消执行"],
      ["uid-auto-listen-btn", "uid_auto", "开启 UID 自动化监听", "停止 UID 监听"],
    ];
    for (const [id, mode, idleText, activeText] of map) {
      const btn = el(id);
      if (!btn) continue;
      const on = activeProTool === mode;
      btn.textContent = on ? activeText : idleText;
      btn.classList.toggle("is-scanning", on);
    }
  }

  function makeCardShell({ name, kind = "url", summary, payloadText, ndefBase64 = "", uid = "", sak = "", atqa = "", ats = "", aarPkg = "", btMac = "", btName = "", multiRecords: recs = null, theme = "glacier" }) {
    return {
      id: "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name,
      kind,
      summary: summary || payloadText || name,
      payloadText: payloadText || "",
      wifiPass: "",
      ndefBase64,
      uid,
      sak,
      atqa,
      ats,
      aarPkg,
      btMac,
      btName,
      ...(Array.isArray(recs) ? { multiRecords: recs } : {}),
      theme,
      pattern: rootEl.dataset.defaultCardPattern || "chevron",
      bgImage: "",
      bgStyle: null,
      hideInfo: false,
      useCount: 0,
      lastUsedAt: 0,
      pinned: false,
      createdAt: Date.now(),
    };
  }

  function clearToolPaneInputs(toolKey) {
    if (toolKey === "music-tpl" || toolKey === "vcard-wifi") {
      clearLabTemplateForm?.(toolKey);
      return;
    }
    if (toolKey === "app-launch") {
      appPresetKey = "";
      if (el("tpl-app-presets")) {
        for (const b of el("tpl-app-presets").querySelectorAll("button[data-app-preset]")) {
          b.classList.remove("is-active");
        }
      }
      if (el("tpl-app-name")) el("tpl-app-name").value = "";
      if (el("tpl-app-uri")) el("tpl-app-uri").value = "";
      if (el("tpl-app-pkg")) el("tpl-app-pkg").value = "";
      return;
    }
    if (toolKey === "car-nav") {
      if (el("tpl-nav-name")) el("tpl-nav-name").value = "";
      if (el("tpl-nav-dest")) el("tpl-nav-dest").value = "";
      if (el("tpl-nav-coords")) el("tpl-nav-coords").value = "";
      return;
    }
    if (toolKey === "bt-oob") {
      if (el("tpl-bt-name")) el("tpl-bt-name").value = "";
      if (el("tpl-bt-mac")) el("tpl-bt-mac").value = "";
      if (el("tpl-bt-devname")) el("tpl-bt-devname").value = "";
      return;
    }
    if (toolKey === "move-car") {
      if (el("tpl-move-name")) el("tpl-move-name").value = "";
      if (el("tpl-move-phone")) el("tpl-move-phone").value = "";
      if (el("tpl-move-body")) el("tpl-move-body").value = "";
      return;
    }
    if (toolKey === "smart-home") {
      if (el("tpl-home-name")) el("tpl-home-name").value = "";
      if (el("tpl-home-sc-name")) el("tpl-home-sc-name").value = "";
      if (el("tpl-home-wh-url")) el("tpl-home-wh-url").value = "";
      return;
    }
    if (toolKey === "multi-ndef") {
      if (el("multi-card-name")) el("multi-card-name").value = "";
      if (el("multi-aar-pkg")) el("multi-aar-pkg").value = "";
      multiRecords = [{ type: "url", value1: "", value2: "", value3: "", value4: "" }];
      renderMultiRecords();
      return;
    }
    if (toolKey === "ntag-pwd") {
      if (el("ntag-pwd-new")) el("ntag-pwd-new").value = "";
      if (el("ntag-pwd-cur")) el("ntag-pwd-cur").value = "";
      if (el("ntag-pwd-protect-read")) el("ntag-pwd-protect-read").checked = false;
      setStatus("ntag-pwd-status", "");
      return;
    }
    if (toolKey === "m1") {
      if (el("m1-extra-keys")) el("m1-extra-keys").value = "";
      if (el("m1-cuid-input")) el("m1-cuid-input").value = "";
      if (el("m1-write-b0")) el("m1-write-b0").checked = false;
      lastM1DumpB64 = "";
      lastM1Uid = "";
      lastM1Meta = null;
      if (el("m1-export-mfd")) el("m1-export-mfd").disabled = true;
      if (el("m1-write-dump-btn")) el("m1-write-dump-btn").disabled = true;
      if (el("m1-dump-wrap")) el("m1-dump-wrap").hidden = true;
      if (el("m1-dump-view")) el("m1-dump-view").textContent = "";
      setStatus("m1-status", "");
      return;
    }
    if (toolKey === "uid-auto") {
      if (el("uid-auto-uid")) el("uid-auto-uid").value = "";
      if (el("uid-auto-label")) el("uid-auto-label").value = "";
      if (el("uid-auto-value")) el("uid-auto-value").value = "";
      setStatus("uid-auto-status", "");
    }
  }

  function saveGeneratedCard(card, goWrite, sourceToolKey = "") {
    if (!card) return;
    if (card.kind !== "uid" && !String(card.ndefBase64 || "").trim()) {
      showToast("NDEF 编码失败，已阻止保存空白卡片", true);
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
      showToast(`已将「${card.name}」存入卡包`, false);
    }
  }

  function applySceneGridExpanded(expanded, persist = false) {
    const grid = el("scene-tpl-grid");
    const btn = el("scene-tpl-toggle");
    if (!grid || !btn) return;
    grid.classList.toggle("is-collapsed", !expanded);
    btn.setAttribute("aria-expanded", String(expanded));
    btn.textContent = expanded ? "收起 ▴" : "展开全部 (8) ▾";
    if (persist) {
      try { localStorage.setItem(SCENE_EXPANDED_KEY, expanded ? "1" : "0"); } catch {}
    }
  }

  (() => {
    let savedExpanded = false;
    try { savedExpanded = localStorage.getItem(SCENE_EXPANDED_KEY) === "1"; } catch {}
    applySceneGridExpanded(savedExpanded, false);
    el("scene-tpl-toggle")?.addEventListener("click", () => {
      const grid = el("scene-tpl-grid");
      const next = grid ? grid.classList.contains("is-collapsed") : false;
      emitHaptic?.(false);
      applySceneGridExpanded(next, true);
    });
  })();

  function openToolSheet(toolKey) {
    if (!toolKey) return;
    currentToolKey = toolKey;
    toolSheetOpen = true;
    const titleEl = el("tool-sheet-title");
    if (titleEl) titleEl.textContent = TOOL_TITLES[toolKey] || "NFC 工具";

    const clearBtn = el("tool-sheet-clear");
    if (clearBtn) clearBtn.hidden = !CLEARABLE_TOOLS.has(toolKey);

    for (const pane of document.querySelectorAll(".tool-pane")) {
      pane.hidden = pane.dataset.toolPane !== toolKey;
    }

    if (toolKey === "assets") renderStickerAssets();
    if (toolKey === "multi-ndef") renderMultiRecords();
    if (toolKey === "uid-auto") renderUidAutoRules();

    el("tool-backdrop")?.classList.add("is-open");
    el("tool-backdrop")?.setAttribute("aria-hidden", "false");
    el("tool-sheet")?.classList.add("is-open");
    el("tool-sheet")?.setAttribute("aria-hidden", "false");
    if (el("tool-sheet")) el("tool-sheet").scrollTop = 0;
    emitHaptic?.(false);
    syncBackInterceptor?.();
    syncPageScrollLock?.();
  }

  function closeToolSheet() {
    if (!toolSheetOpen) return;
    toolSheetOpen = false;
    currentToolKey = "";
    editingMultiCardId = "";
    if (el("multi-save-btn")) el("multi-save-btn").textContent = "存入卡包";
    if (el("multi-write-btn")) el("multi-write-btn").textContent = "创建并写入贴纸";
    stopLabTools?.(true);
    stopProTools(true);
    el("tool-backdrop")?.classList.remove("is-open");
    el("tool-backdrop")?.setAttribute("aria-hidden", "true");
    el("tool-sheet")?.classList.remove("is-open");
    el("tool-sheet")?.setAttribute("aria-hidden", "true");
    syncBackInterceptor?.();
    syncPageScrollLock?.();
  }

  function openMultiEditorForCard(card) {
    if (!card) return;
    editingMultiCardId = card.id;
    multiRecords = Array.isArray(card.multiRecords) && card.multiRecords.length > 0
      ? card.multiRecords.map((r) => ({ type: r.type || "url", value1: r.value1 || "", value2: r.value2 || "", value3: r.value3 || "", value4: r.value4 || "" }))
      : [{ type: "url", value1: card.payloadText || "", value2: "", value3: "", value4: "" }];
    if (el("multi-card-name")) el("multi-card-name").value = card.name || "";
    if (el("multi-aar-pkg")) el("multi-aar-pkg").value = card.aarPkg || "";
    openToolSheet("multi-ndef");
    if (el("tool-sheet-title")) el("tool-sheet-title").textContent = "编辑多记录复合卡";
    if (el("multi-save-btn")) el("multi-save-btn").textContent = "保存修改";
    if (el("multi-write-btn")) el("multi-write-btn").textContent = "保存并写入贴纸";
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
    const toolKey = trigger.dataset.openTool;
    if (toolKey) openToolSheet(toolKey);
  });

  el("read-open-transit")?.addEventListener("click", () => { openAdvSection?.("query"); });
  el("write-more-tools")?.addEventListener("click", () => { openAdvSection?.("workshop"); });

  function switchAdvTab(target) {
    const bar = el("adv-subtabs");
    if (!bar) return;
    if (target !== "query") {
      clearTransitQueryUi();
      clearLabInspectResult?.();
    }
    for (const b of bar.querySelectorAll("button[data-adv-tab]")) {
      const active = b.dataset.advTab === target;
      b.classList.toggle("is-active", active);
      b.setAttribute("aria-pressed", String(active));
    }
    for (const pane of document.querySelectorAll(".adv-subpane")) {
      pane.hidden = pane.dataset.advPane !== target;
    }
    if (target === "geek") refreshHceDebugUi();
  }

  el("adv-subtabs")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-adv-tab]");
    if (!btn) return;
    emitHaptic?.(false);
    switchAdvTab(btn.dataset.advTab);
  });

  function paintTransitView(prefix) {
    const state = transitViews[prefix];
    const res = state?.data;
    if (!res) return;
    const revealed = Boolean(state.revealed);

    const nameEl = el(`${prefix}-name`);
    const noEl = el(`${prefix}-no`);
    const balEl = el(`${prefix}-balance`);
    const noteEl = el(`${prefix}-balance-note`);
    const uidEl = el(`${prefix}-uid`);
    const expEl = el(`${prefix}-exp`);
    const eyeBtn = el(`${prefix}-eye-btn`);

    if (nameEl) nameEl.textContent = res.cardName || "ISO-DEP 智能卡";
    if (noEl) {
      const maskedNo = res.cardNumberMasked || res.cardNumber || "—";
      const fullNo = res.cardNumberFull || maskedNo;
      noEl.textContent = revealed ? fullNo : maskedNo;
    }
    if (balEl && noteEl) {
      if (res.hasOfflineBalance && res.balance) {
        balEl.hidden = false;
        balEl.textContent = res.balance;
        noteEl.textContent = res.balanceNote || "";
        noteEl.hidden = !res.balanceNote;
      } else {
        balEl.hidden = true;
        noteEl.textContent = res.balanceNote || "未开通脱机电子现金 · 主账户余额仅存银行端，NFC 无法离线读取";
        noteEl.hidden = false;
      }
    }
    if (uidEl) uidEl.textContent = revealed ? (res.uid || "—") : (res.uidMasked || res.uid || "—");
    if (expEl) expEl.textContent = revealed ? (res.expiry || "—") : (res.expiryMasked || res.expiry || "—");
    if (eyeBtn) {
      eyeBtn.setAttribute("aria-pressed", String(revealed));
      eyeBtn.setAttribute("aria-label", revealed ? "隐藏完整卡号与隐私信息" : "显示完整卡号与隐私信息");
      const iconOff = eyeBtn.querySelector(".eye-icon-off");
      const iconOn = eyeBtn.querySelector(".eye-icon-on");
      if (iconOff) iconOff.toggleAttribute("hidden", revealed);
      if (iconOn) iconOn.toggleAttribute("hidden", !revealed);
    }
  }

  function renderTransitLogsInto(prefix, logsId, logs) {
    const logsEl = el(logsId);
    if (!logsEl) return;
    logsEl.replaceChildren();
    const arr = Array.isArray(logs) ? logs : [];
    if (arr.length === 0) {
      const empty = document.createElement("p");
      empty.className = "micro-note";
      empty.textContent = "该卡片未公开或暂无最近脱机刷卡流水记录";
      logsEl.append(empty);
      return;
    }
    const state = transitViews[prefix];
    const expanded = Boolean(state?.logsExpanded);
    const visible = expanded ? arr : arr.slice(0, 3);
    for (const log of visible) {
      const row = document.createElement("div");
      row.className = "transit-log-row";
      row.innerHTML =
        `<div><strong>${log.type}</strong><span class="micro-note">${log.time}</span></div>` +
        `<strong class="${log.isTopUp ? "amt-in" : "amt-out"}">${log.amount}</strong>`;
      logsEl.append(row);
    }
    if (arr.length > 3) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "transit-logs-toggle";
      toggle.textContent = expanded ? "收起流水 ▴" : `展开全部 ${arr.length} 条流水 ▾`;
      toggle.addEventListener("click", () => {
        if (state) state.logsExpanded = !state.logsExpanded;
        emitHaptic?.(false);
        renderTransitLogsInto(prefix, logsId, arr);
      });
      logsEl.append(toggle);
    }
  }

  function bindTransitPrivacyControls(prefix) {
    el(`${prefix}-eye-btn`)?.addEventListener("click", () => {
      const state = transitViews[prefix];
      if (!state?.data) return;
      state.revealed = !state.revealed;
      emitHaptic?.(false);
      paintTransitView(prefix);
    });

    el(`${prefix}-no`)?.addEventListener("click", () => {
      const state = transitViews[prefix];
      if (!state?.data || !state.data.hasCardNumber) return;
      if (!state.revealed) {
        state.revealed = true;
        emitHaptic?.(false);
        paintTransitView(prefix);
        return;
      }
      const digits = String(state.data.cardNumberFull || "").replace(/\s+/g, "");
      if (digits) {
        bridge?.copyText?.(digits);
        showToast("已复制完整卡号", false);
      }
    });
  }

  bindTransitPrivacyControls("rt");
  bindTransitPrivacyControls("transit");

  function renderReadTransitCard(res) {
    const box = el("read-transit-card");
    if (!box) return;
    if (!res || !res.ok) {
      transitViews.rt.data = null;
      transitViews.rt.revealed = false;
      transitViews.rt.logsExpanded = false;
      box.hidden = true;
      return;
    }
    transitViews.rt.data = res;
    transitViews.rt.revealed = false;
    transitViews.rt.logsExpanded = false;
    box.hidden = false;
    paintTransitView("rt");
    renderTransitLogsInto("rt", "rt-logs", res.logs);
  }

  function renderAdvTransitResult(res) {
    const panel = el("transit-result");
    if (!panel) return;
    transitViews.transit.data = res;
    transitViews.transit.revealed = false;
    transitViews.transit.logsExpanded = false;
    panel.hidden = false;
    paintTransitView("transit");
    renderTransitLogsInto("transit", "transit-logs", res.logs);
    const saveBtn = el("transit-save-card");
    if (saveBtn) saveBtn.hidden = !res.uid;
  }

  function clearTransitQueryUi() {
    transitViews.transit.data = null;
    transitViews.transit.revealed = false;
    transitViews.transit.logsExpanded = false;
    const panel = el("transit-result");
    if (panel) panel.hidden = true;
    for (const id of ["transit-name", "transit-no", "transit-balance", "transit-uid", "transit-exp"]) {
      if (el(id)) el(id).textContent = "—";
    }
    if (el("transit-balance")) el("transit-balance").hidden = true;
    if (el("transit-balance-note")) el("transit-balance-note").textContent = "";
    if (el("transit-logs")) el("transit-logs").replaceChildren();
    if (el("transit-save-card")) el("transit-save-card").hidden = true;
    const eyeBtn = el("transit-eye-btn");
    if (eyeBtn) {
      eyeBtn.setAttribute("aria-pressed", "false");
      const off = eyeBtn.querySelector(".eye-icon-off");
      const on = eyeBtn.querySelector(".eye-icon-on");
      if (off) off.toggleAttribute("hidden", false);
      if (on) on.toggleAttribute("hidden", true);
    }
    setStatus("transit-status", "");
  }

  el("transit-read-btn")?.addEventListener("click", () => {
    if (activeProTool !== "transit_read") {
      clearTransitQueryUi();
    }
    armProTool("transit_read", {}, "transit-status", "请将银行卡或交通卡贴近手机背面（保持 1 秒）…");
  });

  el("transit-save-card")?.addEventListener("click", () => {
    const res = transitViews.transit.data;
    if (!res || !res.uid) return;
    const isBank = res.cardKind === "bank";
    const card = makeCardShell({
      name: (res.cardName || "智能卡").slice(0, 32),
      kind: "uid",
      summary: `静态卡号 · ${res.uid}`,
      payloadText: res.uid,
      uid: res.uid,
      sak: res.sak || "",
      atqa: res.atqa || "",
      ats: res.ats || "",
      theme: isBank ? "obsidian" : "teal",
    });
    card.hideInfo = true;
    const ok = commitCards((draft) => {
      draft.unshift(card);
      return draft;
    });
    if (!ok) return;
    renderWallet();
    renderWriteSources();
    showToast(`已将「${card.name}」的 UID 与射频参数存入卡包`, false);
  });

  el("tpl-app-presets")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-app-preset]");
    if (!btn) return;
    const key = btn.dataset.appPreset;
    const p = APP_LAUNCH_PRESETS[key];
    if (!p) return;
    appPresetKey = key;
    for (const b of el("tpl-app-presets").querySelectorAll("button[data-app-preset]")) {
      b.classList.toggle("is-active", b.dataset.appPreset === key);
    }
    if (el("tpl-app-name")) el("tpl-app-name").value = p.name;
    if (el("tpl-app-uri")) el("tpl-app-uri").value = p.uri;
    if (el("tpl-app-pkg")) el("tpl-app-pkg").value = p.pkg;
    emitHaptic?.(false);
  });

  function buildAppLaunchCard() {
    const name = (el("tpl-app-name")?.value || "").trim() || "App 快捷启动";
    const uri = (el("tpl-app-uri")?.value || "").trim();
    const pkg = (el("tpl-app-pkg")?.value || "").trim();
    if (!uri && !pkg) {
      showToast("请至少填写直达深链或 Android 应用包名", true);
      return null;
    }
    const recs = uri ? [{ type: "url", value1: uri }] : [];
    const b64 = bridge?.encodeMultiNdef?.(JSON.stringify(recs), pkg) || "";
    if (!b64) {
      showToast("编码失败，请检查深链或包名格式（包名需含小数点）", true);
      return null;
    }
    const presetTheme = APP_LAUNCH_PRESETS[appPresetKey]?.theme || "alipay";
    return makeCardShell({
      name,
      kind: "url",
      summary: uri ? (pkg ? `${uri} · AAR:${pkg}` : uri) : `启动应用 · ${pkg}`,
      payloadText: uri,
      aarPkg: pkg,
      ndefBase64: b64,
      theme: presetTheme,
    });
  }
  el("tpl-app-save")?.addEventListener("click", () => saveGeneratedCard(buildAppLaunchCard(), false, "app-launch"));
  el("tpl-app-write")?.addEventListener("click", () => saveGeneratedCard(buildAppLaunchCard(), true, "app-launch"));

  el("tpl-nav-app-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-nav-app]");
    if (!btn) return;
    navAppKey = btn.dataset.navApp;
    for (const b of el("tpl-nav-app-seg").querySelectorAll("button[data-nav-app]")) {
      const on = b.dataset.navApp === navAppKey;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    emitHaptic?.(false);
  });

  function buildCarNavCard() {
    const dest = (el("tpl-nav-dest")?.value || "").trim();
    const coordsRaw = (el("tpl-nav-coords")?.value || "").trim().replace(/，/g, ",");
    const parts = coordsRaw ? coordsRaw.split(",").map((s) => s.trim()) : [];
    const hasCoords = parts.length === 2 && !Number.isNaN(Number(parts[0])) && !Number.isNaN(Number(parts[1]));
    if (!dest && !hasCoords) {
      showToast("请输入目的地名称或经纬度坐标", true);
      return null;
    }
    let uri = "";
    let aar = "";
    let labelPrefix = "车载导航";
    if (navAppKey === "amap_web") {
      labelPrefix = "高德通用导航";
      if (hasCoords) {
        uri = `https://uri.amap.com/navigation?to=${parts[1]},${parts[0]},${encodeURIComponent(dest || "目的地")}&mode=car&policy=1&src=NFCVault&callnative=1`;
      } else {
        uri = `https://uri.amap.com/search?keyword=${encodeURIComponent(dest)}&src=NFCVault&callnative=1`;
      }
    } else if (navAppKey === "amap") {
      labelPrefix = "高德直达导航";
      aar = "com.autonavi.minimap";
      if (hasCoords) {
        uri = `androidamap://navi?sourceApplication=NFCVault&poiname=${encodeURIComponent(dest || "目的地")}&lat=${parts[0]}&lon=${parts[1]}&dev=0&style=2`;
      } else {
        uri = `androidamap://keywordNavi?sourceApplication=NFCVault&keyword=${encodeURIComponent(dest)}&style=2`;
      }
    } else if (navAppKey === "baidu") {
      labelPrefix = "百度导航";
      aar = "com.baidu.BaiduMap";
      if (hasCoords) {
        uri = `baidumap://map/navi?location=${parts[0]},${parts[1]}&query=${encodeURIComponent(dest || "目的地")}&coord_type=gcj02&src=NFCVault`;
      } else {
        uri = `baidumap://map/navi?query=${encodeURIComponent(dest)}&src=NFCVault`;
      }
    } else {
      labelPrefix = "Apple 地图导航";
      uri = hasCoords
        ? `https://maps.apple.com/?daddr=${parts[0]},${parts[1]}&dirflg=d`
        : `https://maps.apple.com/?daddr=${encodeURIComponent(dest)}&dirflg=d`;
    }
    const b64 = aar
      ? (bridge?.encodeMultiNdef?.(JSON.stringify([{ type: "url", value1: uri }]), aar) || "")
      : (bridge?.encodeNdef?.("url", uri, "") || "");
    if (!b64) {
      showToast("导航卡片编码失败", true);
      return null;
    }
    const name = (el("tpl-nav-name")?.value || "").trim() || `导航 · ${dest || coordsRaw}`;
    return makeCardShell({
      name,
      kind: "url",
      summary: `${labelPrefix} · ${dest || coordsRaw}`,
      payloadText: uri,
      aarPkg: aar,
      ndefBase64: b64,
      theme: "glacier",
    });
  }
  el("tpl-nav-save")?.addEventListener("click", () => saveGeneratedCard(buildCarNavCard(), false, "car-nav"));
  el("tpl-nav-write")?.addEventListener("click", () => saveGeneratedCard(buildCarNavCard(), true, "car-nav"));

  function buildBtOobCard() {
    const mac = (el("tpl-bt-mac")?.value || "").trim();
    const clean = mac.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
    if (clean.length !== 12) {
      showToast("请输入 12 位十六进制蓝牙 MAC 地址（如 AA:BB:CC:DD:EE:FF）", true);
      return null;
    }
    const devName = (el("tpl-bt-devname")?.value || "").trim();
    const b64 = bridge?.encodeMultiNdef?.(JSON.stringify([{ type: "bluetooth", value1: clean, value2: devName }]), "") || "";
    if (!b64) {
      showToast("蓝牙 OOB 编码失败", true);
      return null;
    }
    const formattedMac = clean.replace(/(..)(?=.)/g, "$1:");
    const name = (el("tpl-bt-name")?.value || "").trim() || (devName ? `蓝牙 · ${devName}` : `蓝牙 ${formattedMac.slice(-5)}`);
    return makeCardShell({
      name,
      kind: "bluetooth",
      summary: `蓝牙配对 · ${devName ? `${devName} (${formattedMac})` : formattedMac}`,
      payloadText: formattedMac,
      btMac: formattedMac,
      btName: devName,
      ndefBase64: b64,
      theme: "indigo",
    });
  }
  el("tpl-bt-save")?.addEventListener("click", () => saveGeneratedCard(buildBtOobCard(), false, "bt-oob"));
  el("tpl-bt-write")?.addEventListener("click", () => saveGeneratedCard(buildBtOobCard(), true, "bt-oob"));

  el("tpl-move-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-move-mode]");
    if (!btn) return;
    moveModeKey = btn.dataset.moveMode;
    for (const b of el("tpl-move-seg").querySelectorAll("button[data-move-mode]")) {
      const on = b.dataset.moveMode === moveModeKey;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    if (el("tpl-move-sms-wrap")) el("tpl-move-sms-wrap").hidden = moveModeKey !== "sms";
    emitHaptic?.(false);
  });

  function buildMoveCarCard() {
    const phone = (el("tpl-move-phone")?.value || "").trim();
    if (!phone) {
      showToast("请输入联系电话", true);
      return null;
    }
    const body = (el("tpl-move-body")?.value || "").trim();
    const uri = moveModeKey === "sms"
      ? `sms:${phone}${body ? `?body=${encodeURIComponent(body)}` : ""}`
      : `tel:${phone}`;
    const b64 = bridge?.encodeNdef?.("url", uri, "") || "";
    if (!b64) {
      showToast("联系卡片编码失败", true);
      return null;
    }
    const name = (el("tpl-move-name")?.value || "").trim() || (moveModeKey === "sms" ? `快捷短信 · ${phone}` : `快捷拨号 · ${phone}`);
    return makeCardShell({
      name,
      kind: "url",
      summary: moveModeKey === "sms" ? `短信 · ${phone}` : `拨号 · ${phone}`,
      payloadText: uri,
      ndefBase64: b64,
      theme: "amber",
    });
  }
  el("tpl-move-save")?.addEventListener("click", () => saveGeneratedCard(buildMoveCarCard(), false, "move-car"));
  el("tpl-move-write")?.addEventListener("click", () => saveGeneratedCard(buildMoveCarCard(), true, "move-car"));

  el("tpl-home-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-home-mode]");
    if (!btn) return;
    homeModeKey = btn.dataset.homeMode;
    for (const b of el("tpl-home-seg").querySelectorAll("button[data-home-mode]")) {
      const on = b.dataset.homeMode === homeModeKey;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    if (el("tpl-home-sc-wrap")) el("tpl-home-sc-wrap").hidden = homeModeKey !== "shortcut";
    if (el("tpl-home-wh-wrap")) el("tpl-home-wh-wrap").hidden = homeModeKey === "shortcut";
    emitHaptic?.(false);
  });

  function buildSmartHomeCard() {
    let uri = "";
    let defaultName = "";
    if (homeModeKey === "shortcut") {
      const sc = (el("tpl-home-sc-name")?.value || "").trim();
      if (!sc) {
        showToast("请输入快捷指令名称", true);
        return null;
      }
      uri = `shortcuts://run-shortcut?name=${encodeURIComponent(sc)}`;
      defaultName = `指令 · ${sc}`;
    } else {
      uri = (el("tpl-home-wh-url")?.value || "").trim();
      if (!uri) {
        showToast("请输入 Webhook 或自动化链接", true);
        return null;
      }
      defaultName = "智能家居场景";
    }
    const b64 = bridge?.encodeNdef?.("url", uri, "") || "";
    if (!b64) {
      showToast("智能家居卡片编码失败", true);
      return null;
    }
    const name = (el("tpl-home-name")?.value || "").trim() || defaultName;
    return makeCardShell({
      name,
      kind: "url",
      summary: uri,
      payloadText: uri,
      ndefBase64: b64,
      theme: "teal",
    });
  }
  el("tpl-home-save")?.addEventListener("click", () => saveGeneratedCard(buildSmartHomeCard(), false, "smart-home"));
  el("tpl-home-write")?.addEventListener("click", () => saveGeneratedCard(buildSmartHomeCard(), true, "smart-home"));

  el("ntag-pwd-set-btn")?.addEventListener("click", () => {
    const newPassword = (el("ntag-pwd-new")?.value || "").trim();
    const currentPassword = (el("ntag-pwd-cur")?.value || "").trim();
    const protectRead = Boolean(el("ntag-pwd-protect-read")?.checked);
    if (!/^[0-9a-fA-F]{8}$/.test(newPassword.replace(/[^0-9a-fA-F]/g, ""))) {
      return showToast("请输入 8 位十六进制密码（如 1234ABCD）", true);
    }
    armProTool("ntag_set_pwd", { newPassword, currentPassword, protectRead }, "ntag-pwd-status", "已就绪：请将 NTAG213/215/216 贴纸贴近手机背面写入密码保护…");
  });

  el("ntag-pwd-verify-btn")?.addEventListener("click", () => {
    const password = (el("ntag-pwd-cur")?.value || el("ntag-pwd-new")?.value || "").trim();
    if (!/^[0-9a-fA-F]{8}$/.test(password.replace(/[^0-9a-fA-F]/g, ""))) {
      return showToast("请输入要校验的 8 位十六进制密码", true);
    }
    armProTool("ntag_verify_pwd", { password }, "ntag-pwd-status", "已就绪：请贴近贴纸验证硬件密码…");
  });

  el("ntag-pwd-clear-btn")?.addEventListener("click", () => {
    const currentPassword = (el("ntag-pwd-cur")?.value || el("ntag-pwd-new")?.value || "").trim();
    if (!/^[0-9a-fA-F]{8}$/.test(currentPassword.replace(/[^0-9a-fA-F]/g, ""))) {
      return showToast("请先输入当前 8 位十六进制密码以解除保护", true);
    }
    armProTool("ntag_clear_pwd", { currentPassword }, "ntag-pwd-status", "已就绪：请贴近贴纸解除硬件密码保护…");
  });

  el("ntag-dump-btn")?.addEventListener("click", () => {
    const password = (el("ntag-page-pwd")?.value || "").trim();
    armProTool("ntag_dump", { password }, "ntag-page-status", "请贴近 NTAG 贴纸读取底层内存页…");
  });

  el("ntag-write-page-btn")?.addEventListener("click", () => {
    const page = parseInt(el("ntag-write-page-num")?.value || "", 10);
    const hex = (el("ntag-write-page-hex")?.value || "").trim();
    const password = (el("ntag-page-pwd")?.value || "").trim();
    if (!Number.isInteger(page) || page < 4) {
      return showToast("安全保护：页号必须 >= 4（禁止改写 UID/静态锁定位）", true);
    }
    if (!/^[0-9a-fA-F]{8}$/.test(hex.replace(/[^0-9a-fA-F]/g, ""))) {
      return showToast("页数据必须为 4 字节（8 位十六进制，如 00 00 00 00）", true);
    }
    armProTool("ntag_write_page", { page, hex, password }, "ntag-page-status", `已就绪：请贴近贴纸写入第 ${page} 页…`);
  });

  function renderNtagPages(res) {
    const wrap = el("ntag-pages-wrap");
    const list = el("ntag-pages-list");
    const meta = el("ntag-pages-meta");
    if (!wrap || !list) return;
    lastNtagPages = Array.isArray(res.pages) ? res.pages : [];
    wrap.hidden = false;
    const cntTxt = res.counter >= 0 ? ` · 硬件计数 ${res.counter} 次` : "";
    const pwdTxt = res.passwordProtected ? " · 已设密码保护" : "";
    if (meta) meta.textContent = `${res.model || "NTAG"} · ${res.uid || "—"}${cntTxt}${pwdTxt}`;

    list.replaceChildren();
    for (const row of lastNtagPages) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "hex-page-row" + (row.locked ? " is-locked" : "");
      item.innerHTML =
        `<span class="hex-pg-num">P${String(row.page).padStart(3, "0")}</span>` +
        `<code class="hex-pg-bytes">${row.hex}</code>` +
        `<code class="hex-pg-ascii">${row.ascii || ""}</code>` +
        `<span class="hex-pg-tag">${row.region || ""}</span>`;
      item.addEventListener("click", () => {
        if (row.page >= 4 && !row.locked) {
          el("ntag-write-page-num").value = String(row.page);
          el("ntag-write-page-hex").value = row.hex;
          showToast(`已填入第 ${row.page} 页数据，可修改后写入`, false);
        }
      });
      list.append(item);
    }
  }

  el("m1-read-btn")?.addEventListener("click", () => {
    const keys = el("m1-extra-keys")?.value || "";
    armProTool("m1_read", { keys }, "m1-status", "请将 MIFARE Classic (M1) 门禁/校园卡贴近手机背面…");
  });

  el("m1-cuid-btn")?.addEventListener("click", () => {
    const uid = (el("m1-cuid-input")?.value || "").trim();
    const clean = uid.replace(/[^0-9a-fA-F]/g, "");
    if (clean.length !== 8) return showToast("CUID 0 块需要 4 字节（8 位十六进制）UID", true);
    const keys = el("m1-extra-keys")?.value || "";
    armProTool("m1_write_cuid", { uid, keys }, "m1-status", `已就绪：请将 CUID/FUID 空白卡贴近背面写入 UID ${uid}…`);
  });

  el("m1-export-mfd")?.addEventListener("click", () => {
    if (!lastM1DumpB64) return showToast("请先读取 M1 卡片或导入 .mfd 文件", true);
    const name = `M1-${(lastM1Uid || "dump").replace(/:/g, "")}.mfd`;
    bridge?.exportMfdDump?.(lastM1DumpB64, name);
  });

  el("m1-import-mfd")?.addEventListener("click", () => { bridge?.importMfdDump?.(); });

  el("m1-save-card")?.addEventListener("click", () => {
    const uid = lastM1Uid || (el("m1-cuid-input")?.value || "").trim();
    if (!uid) return showToast("暂无可保存的 M1 卡号", true);
    const card = makeCardShell({
      name: `M1 门禁卡 · ${uid.slice(-5)}`,
      kind: "uid",
      summary: `静态卡号 · ${uid}`,
      payloadText: uid,
      uid,
      sak: lastM1Meta?.sak || "08",
      atqa: lastM1Meta?.atqa || "0004",
      ats: "",
      theme: "copper",
    });
    saveGeneratedCard(card, false, "");
  });

  el("m1-write-dump-btn")?.addEventListener("click", () => {
    if (!lastM1DumpB64) return showToast("请先读取源 M1 卡或导入 .mfd 文件", true);
    const writeBlock0 = Boolean(el("m1-write-b0")?.checked);
    const keys = el("m1-extra-keys")?.value || "";
    confirmTask(
      "回写 M1 数据块？",
      writeBlock0
        ? "将把缓存的 Dump 数据块与 0 块（UID）写入目标 CUID 卡（自动跳过密钥控制块以防锁死）。"
        : "将把缓存的 Dump 用户数据块写入目标 M1 卡（跳过 0 块与密钥控制块）。",
      "准备写入",
      () => {
        armProTool("m1_write_dump", { dumpBase64: lastM1DumpB64, writeBlock0, keys }, "m1-status", "已就绪：请将目标 M1 / CUID 卡贴近手机背面完成写入…");
      }
    );
  });

  function renderM1Result(res) {
    lastM1DumpB64 = res.dumpBase64 || "";
    lastM1Uid = res.uid || "";
    lastM1Meta = { sak: res.sak || "", atqa: res.atqa || "" };
    if (lastM1Uid && el("m1-cuid-input") && !el("m1-cuid-input").value.trim()) {
      el("m1-cuid-input").value = lastM1Uid;
    }
    const expBtn = el("m1-export-mfd");
    const wrBtn = el("m1-write-dump-btn");
    if (expBtn) expBtn.disabled = !lastM1DumpB64;
    if (wrBtn) wrBtn.disabled = !lastM1DumpB64;

    const wrap = el("m1-dump-wrap");
    const pre = el("m1-dump-view");
    if (!wrap || !pre) return;
    wrap.hidden = false;
    const rfLine = [res.atqa ? `ATQA ${res.atqa}` : "", res.sak ? `SAK ${res.sak}` : ""].filter(Boolean).join(" · ");
    const lines = [`UID: ${res.uid || "—"}${rfLine ? ` | ${rfLine}` : ""} | 容量: ${res.size || 0} B | 已解密: ${res.unlockedSectors}/${res.sectorCount}`];
    for (const sec of res.sectors || []) {
      lines.push(`\n[扇区 ${String(sec.sector).padStart(2, "0")}] ${sec.unlocked ? `已解密 (KeyA=${sec.keyA || "-"} KeyB=${sec.keyB || "-"})` : "加密（未命中字典）"}`);
      for (const blk of sec.blocks || []) {
        lines.push(`  B${String(blk.block).padStart(2, "0")}${blk.isTrailer ? "*" : " "} ${blk.hex}`);
      }
    }
    pre.textContent = lines.join("\n");
  }

  const APDU_PRESETS = {
    tunion: { protocol: "isodep", commands: "# 选中交通联合 T-Union 并查余额\n00 A4 04 00 08 A0 00 00 06 32 01 01 05 00\n80 5C 00 02 04" },
    ndef: { protocol: "isodep", commands: "# Type 4 NDEF 握手读取 CC 文件\n00 A4 04 00 07 D2 76 00 00 85 01 01 00\n00 A4 00 0C 02 E1 03\n00 B0 00 00 0F" },
    pse: { protocol: "isodep", commands: "# 选择非接支付环境 PPSE (2PAY.SYS.DDF01)\n00 A4 04 00 0E 32 50 41 59 2E 53 59 53 2E 44 44 46 30 31 00" },
    ntag_ver: { protocol: "nfca", commands: "# NTAG GET_VERSION & READ_CNT & READ Page 0-3\n60\n39 02\n30 00" },
  };

  el("apdu-presets")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-apdu-preset]");
    if (!btn) return;
    const p = APDU_PRESETS[btn.dataset.apduPreset];
    if (!p) return;
    if (el("apdu-proto")) el("apdu-proto").value = p.protocol;
    if (el("apdu-script")) el("apdu-script").value = p.commands;
    emitHaptic?.(false);
  });

  el("apdu-run-btn")?.addEventListener("click", () => {
    const protocol = el("apdu-proto")?.value || "isodep";
    const commands = (el("apdu-script")?.value || "").trim();
    if (!commands) return showToast("请先输入十六进制指令或选择一个预设", true);
    armProTool("raw_apdu", { protocol, commands }, "apdu-status", `已就绪 (${protocol.toUpperCase()})：请贴近卡片执行指令脚本…`);
  });

  function renderRawApduResult(res) {
    const out = el("apdu-output");
    if (!out) return;
    out.hidden = false;
    const lines = [`[${res.protocol}] UID: ${res.uid || "—"}`];
    for (const r of res.results || []) {
      lines.push(`>> ${r.tx}`);
      if (r.ok) lines.push(`<< ${r.rx || "(empty)"}  ${r.sw ? `SW=${r.sw} ` : ""}(${r.ms} ms)`);
      else lines.push(`!! ERROR: ${r.error} (${r.ms} ms)`);
    }
    out.textContent = lines.join("\n");
  }

  function renderMultiRecords() {
    const box = el("multi-rec-list");
    if (!box) return;
    box.replaceChildren();
    multiRecords.forEach((rec, idx) => {
      const card = document.createElement("div");
      card.className = "multi-rec-item";

      const head = document.createElement("div");
      head.className = "multi-rec-head";
      const sel = document.createElement("select");
      sel.innerHTML = [
        ["url", "网址 URI"],
        ["text", "纯文本"],
        ["wifi", "Wi-Fi 配网"],
        ["bluetooth", "蓝牙 OOB 一碰配对"],
        ["tel", "一键拨号"],
        ["sms", "发送短信"],
        ["mailto", "发送邮件"],
        ["geo", "地理坐标"],
      ].map(([v, l]) => `<option value="${v}"${rec.type === v ? " selected" : ""}>${l}</option>`).join("");
      sel.addEventListener("change", () => {
        multiRecords[idx] = { type: sel.value, value1: "", value2: "", value3: "", value4: "" };
        renderMultiRecords();
      });

      const del = document.createElement("button");
      del.type = "button";
      del.className = "mini-action danger-mini";
      del.textContent = "删除";
      del.disabled = multiRecords.length <= 1;
      del.addEventListener("click", () => {
        multiRecords.splice(idx, 1);
        renderMultiRecords();
      });
      head.append(sel, del);
      card.append(head);

      const p1 = {
        url: "https:// 或深链（如 alipays://）",
        text: "输入纯文本内容",
        wifi: "Wi-Fi 名称 (SSID)",
        bluetooth: "蓝牙 MAC 地址（如 AA:BB:CC:DD:EE:FF）",
        tel: "电话号码（如 13800138000）",
        sms: "收件人号码",
        mailto: "收件人邮箱",
        geo: "纬度,经度（如 39.9042,116.4074）",
      }[rec.type] || "内容";

      const i1 = document.createElement("input");
      i1.type = "text";
      i1.placeholder = p1;
      i1.value = rec.value1 || "";
      i1.addEventListener("input", () => { multiRecords[idx].value1 = i1.value; });
      card.append(i1);

      if (["wifi", "bluetooth", "sms", "mailto"].includes(rec.type)) {
        const i2 = document.createElement("input");
        i2.type = "text";
        i2.placeholder = rec.type === "wifi"
          ? "Wi-Fi 密码（开放网络留空）"
          : rec.type === "bluetooth"
            ? "蓝牙设备名称（可选，如 Marshall）"
            : rec.type === "sms"
              ? "短信正文（可选）"
              : "邮件主题（可选）";
        i2.value = rec.value2 || "";
        i2.addEventListener("input", () => { multiRecords[idx].value2 = i2.value; });
        card.append(i2);
      }
      box.append(card);
    });
  }

  el("multi-rec-add")?.addEventListener("click", () => {
    if (multiRecords.length >= 6) return showToast("最多组合 6 条 NDEF 记录", true);
    multiRecords.push({ type: "text", value1: "", value2: "", value3: "", value4: "" });
    renderMultiRecords();
  });

  function buildCompositeCardObject() {
    const valid = multiRecords.filter((r) => (r.value1 || "").trim().length > 0);
    const aar = (el("multi-aar-pkg")?.value || "").trim();
    if (valid.length === 0 && !aar) {
      showToast("请至少填写一条记录或 AAR 应用包名", true);
      return null;
    }
    const b64 = bridge?.encodeMultiNdef?.(JSON.stringify(valid), aar) || "";
    if (!b64) {
      showToast("复合 NDEF 编码失败，请检查 MAC/链接格式", true);
      return null;
    }
    const name = (el("multi-card-name")?.value || "").trim() || `复合卡 (${valid.length}条${aar ? "+AAR" : ""})`;
    const summaryParts = valid.map((r) => `${r.type.toUpperCase()}:${r.value1.trim().slice(0, 24)}`);
    if (aar) summaryParts.push(`AAR:${aar}`);
    const c = makeCardShell({
      name,
      kind: "multi",
      summary: summaryParts.join(" · "),
      payloadText: valid[0]?.value1?.trim() || aar,
      aarPkg: aar,
      multiRecords: valid.map((r) => ({ type: r.type, value1: r.value1 || "", value2: r.value2 || "", value3: r.value3 || "", value4: r.value4 || "" })),
      ndefBase64: b64,
      theme: "indigo",
    });
    c.wifiPass = valid.find((r) => r.type === "wifi")?.value2 || "";
    return c;
  }

  function saveOrUpdateCompositeCard(goWrite) {
    const built = buildCompositeCardObject();
    if (!built || !String(built.ndefBase64 || "").trim()) {
      if (built) showToast("复合 NDEF 编码失败，已阻止保存", true);
      return;
    }
    if (editingMultiCardId) {
      const targetId = editingMultiCardId;
      const ok = commitCards((draft) => {
        const t = draft.find((x) => x.id === targetId);
        if (!t) return draft;
        t.name = built.name;
        t.kind = "multi";
        t.summary = built.summary;
        t.payloadText = built.payloadText;
        t.aarPkg = built.aarPkg;
        t.multiRecords = built.multiRecords;
        t.wifiPass = built.wifiPass;
        t.ndefBase64 = built.ndefBase64;
        t.updatedAt = Date.now();
        return draft;
      });
      if (!ok) return;
      if (targetId === hwState.activeHceId && built.ndefBase64) {
        bridge?.activateHceCard?.(targetId, built.name || "NFC 贴纸", built.ndefBase64);
      }
      renderWallet();
      renderWriteSources();
      closeToolSheet();
      if (goWrite) {
        openDetail?.(null);
        selectWriteWithCard(targetId);
        showToast(`已更新「${built.name}」，贴近贴纸即可覆写`, false);
      } else {
        showToast(`已更新复合卡「${built.name}」`, false);
      }
      return;
    }
    saveGeneratedCard(built, goWrite, "multi-ndef");
  }

  el("multi-save-btn")?.addEventListener("click", () => saveOrUpdateCompositeCard(false));
  el("multi-write-btn")?.addEventListener("click", () => saveOrUpdateCompositeCard(true));

  function renderUidAutoRules() {
    const list = el("uid-auto-list");
    const cardSel = el("uid-auto-card");
    if (cardSel) {
      const prev = cardSel.value;
      cardSel.replaceChildren();
      for (const c of getCards()) {
        const opt = document.createElement("option");
        opt.value = c.id;
        opt.textContent = c.name || c.id;
        cardSel.append(opt);
      }
      if (prev) cardSel.value = prev;
    }
    if (!list) return;
    list.replaceChildren();
    if (uidAutoRules.length === 0) {
      const p = document.createElement("p");
      p.className = "micro-note";
      p.textContent = "暂无绑定规则：把废旧门禁卡/公交卡的 UID 绑定到指定动作，开启监听后一贴即触发";
      list.append(p);
      return;
    }
    uidAutoRules.forEach((rule, idx) => {
      const row = document.createElement("div");
      row.className = "asset-row";
      const info = document.createElement("div");
      info.className = "asset-meta";
      info.innerHTML = `<strong>${rule.label || rule.uid}</strong><span class="micro-note">UID ${rule.uid} → ${rule.actionSummary}</span>`;
      const del = document.createElement("button");
      del.type = "button";
      del.className = "mini-action danger-mini";
      del.textContent = "移除";
      del.addEventListener("click", () => {
        uidAutoRules.splice(idx, 1);
        saveJson(UID_AUTO_KEY, uidAutoRules);
        renderUidAutoRules();
      });
      row.append(info, del);
      list.append(row);
    });
  }

  el("uid-auto-type")?.addEventListener("change", () => {
    const mode = el("uid-auto-type").value;
    if (el("uid-auto-card-wrap")) el("uid-auto-card-wrap").hidden = mode !== "card";
    if (el("uid-auto-value-wrap")) el("uid-auto-value-wrap").hidden = mode === "card";
  });

  el("uid-auto-add-btn")?.addEventListener("click", () => {
    const uid = normalizeUid(el("uid-auto-uid")?.value || "");
    if (uid.replace(/:/g, "").length < 8) return showToast("请输入有效的实体卡 UID（至少 8 位十六进制）", true);
    const actionType = el("uid-auto-type")?.value || "url";
    const label = (el("uid-auto-label")?.value || "").trim() || `废卡 ${uid.slice(-5)}`;
    let actionValue = "";
    let actionSummary = "";
    if (actionType === "card") {
      const cid = el("uid-auto-card")?.value || "";
      const c = getCards().find((x) => x.id === cid);
      if (!c) return showToast("请先选择要触发的卡包卡片", true);
      actionValue = cid;
      actionSummary = `本机触发「${c.name}」`;
    } else if (actionType === "url") {
      actionValue = (el("uid-auto-value")?.value || "").trim();
      if (!actionValue) return showToast("请填写要打开的链接或深链", true);
      actionSummary = `打开链接 ${actionValue.slice(0, 28)}`;
    } else {
      actionValue = (el("uid-auto-value")?.value || "").trim();
      if (!actionValue) return showToast("请填写要自动复制的文本", true);
      actionSummary = `复制文本「${actionValue.slice(0, 18)}」`;
    }
    const existingIdx = uidAutoRules.findIndex((r) => r.uid === uid);
    const entry = { uid, label, actionType, actionValue, actionSummary };
    if (existingIdx >= 0) uidAutoRules[existingIdx] = entry;
    else uidAutoRules.unshift(entry);
    saveJson(UID_AUTO_KEY, uidAutoRules);
    renderUidAutoRules();
    showToast(`已绑定 UID ${uid}`, false);
  });

  el("uid-auto-listen-btn")?.addEventListener("click", () => {
    armProTool("uid_auto", {}, "uid-auto-status", "UID 自动化监听已开启：贴近已绑定废卡立即执行动作（未绑定卡片会自动填入上方 UID 栏）");
  });

  function handleUidAutoTag(info) {
    const uid = normalizeUid(info?.uid || "");
    if (!uid) return;
    if (el("uid-auto-uid")) el("uid-auto-uid").value = uid;
    const rule = uidAutoRules.find((r) => r.uid === uid);
    if (!rule) {
      setStatus("uid-auto-status", `识别到未绑定 UID：${uid}（已自动填入上方输入框，可直接绑定动作）`, "");
      return;
    }
    setStatus("uid-auto-status", `已触发「${rule.label}」→ ${rule.actionSummary}`, "ok");
    if (rule.actionType === "card") {
      triggerCardLocalById?.(rule.actionValue);
    } else if (rule.actionType === "url") {
      bridge?.triggerLocalCard?.("", "url", rule.actionValue, "", uid);
    } else if (rule.actionType === "copy") {
      bridge?.copyText?.(rule.actionValue);
      showToast(`已复制：${rule.actionValue.slice(0, 24)}`, false);
    }
  }

  function recordStickerWrite(tagUid, card) {
    const uid = normalizeUid(tagUid);
    if (!uid || !card || !card.id || !card.ndefBase64) return;
    stickerAssets[uid] = {
      tagUid: uid,
      cardId: card.id,
      cardName: card.name || "NFC 贴纸",
      ndefHash: simpleHash(card.ndefBase64),
      writtenAt: Date.now(),
    };
    saveJson(ASSET_TRACK_KEY, stickerAssets);
    renderStickerAssets();
  }

  function lookupStickerAsset(tagUid) {
    const uid = normalizeUid(tagUid);
    if (!uid) return null;
    const rec = stickerAssets[uid];
    if (!rec) return null;
    const card = getCards().find((c) => c.id === rec.cardId) || null;
    const outOfSync = Boolean(card && card.ndefBase64 && simpleHash(card.ndefBase64) !== rec.ndefHash);
    return { ...rec, card, outOfSync };
  }

  function renderStickerAssets() {
    const list = el("sticker-assets-list");
    if (!list) return;
    list.replaceChildren();
    const entries = Object.values(stickerAssets).sort((a, b) => (b.writtenAt || 0) - (a.writtenAt || 0));
    if (entries.length === 0) {
      const p = document.createElement("p");
      p.className = "micro-note";
      p.textContent = "在「写入」页将卡包卡片写入实体贴纸后，会自动在此记录贴纸 UID 与同步状态";
      list.append(p);
      return;
    }
    const cardsList = getCards();
    for (const rec of entries) {
      const card = cardsList.find((c) => c.id === rec.cardId);
      const outOfSync = Boolean(card && card.ndefBase64 && simpleHash(card.ndefBase64) !== rec.ndefHash);
      const row = document.createElement("div");
      row.className = "asset-row";

      const meta = document.createElement("div");
      meta.className = "asset-meta";
      const badgeHtml = !card
        ? `<span class="lab-badge is-warn">原卡已删</span>`
        : outOfSync
          ? `<span class="lab-badge is-warn">待同步</span>`
          : `<span class="lab-badge">已同步</span>`;
      meta.innerHTML =
        `<div class="asset-title-line"><strong>${card?.name || rec.cardName}</strong>${badgeHtml}</div>` +
        `<span class="micro-note">贴纸 UID ${rec.tagUid} · ${fmtShortTime(rec.writtenAt)}</span>`;

      const actions = document.createElement("div");
      actions.className = "asset-actions";
      if (card?.ndefBase64 && outOfSync) {
        const syncBtn = document.createElement("button");
        syncBtn.type = "button";
        syncBtn.className = "mini-action accent-action";
        syncBtn.textContent = "一键同步";
        syncBtn.addEventListener("click", () => {
          closeToolSheet();
          openDetail?.(null);
          if (typeof syncSticker === "function") {
            syncSticker(card.id, { uid: rec.tagUid });
          } else {
            selectWriteWithCard(card.id);
          }
        });
        actions.append(syncBtn);
      }
      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "mini-action";
      rmBtn.textContent = "解绑";
      rmBtn.addEventListener("click", () => {
        delete stickerAssets[rec.tagUid];
        saveJson(ASSET_TRACK_KEY, stickerAssets);
        renderStickerAssets();
      });
      actions.append(rmBtn);

      row.append(meta, actions);
      list.append(row);
    }
  }

  function renderApduLogs() {
    const box = el("hce-sniffer-log");
    if (!box) return;
    if (apduLogs.length === 0) {
      box.textContent = "暂无 APDU 通信记录（开启卡片模拟并让读卡器/另一台手机贴近即可实时抓包）";
      return;
    }
    const lines = apduLogs.slice(-60).reverse().map((it) => {
      const d = new Date(it.time || Date.now());
      const ts = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
      return `[${ts}] ${it.note ? `(${it.note}) ` : ""}${it.ms}ms SW=${it.sw || "--"}\n  RX: ${it.rx}\n  TX: ${it.tx}`;
    });
    box.textContent = lines.join("\n\n");
  }

  function renderCustomApduRules() {
    const list = el("hce-rule-list");
    if (!list) return;
    list.replaceChildren();
    if (customApduRules.length === 0) {
      const p = document.createElement("p");
      p.className = "micro-note";
      p.textContent = "暂无自定义应答规则（命中前缀时优先返回自定义十六进制响应）";
      list.append(p);
      return;
    }
    customApduRules.forEach((rule, idx) => {
      const row = document.createElement("div");
      row.className = "asset-row";
      const meta = document.createElement("div");
      meta.className = "asset-meta";
      meta.innerHTML =
        `<strong>${rule.label || "自定义规则"}</strong>` +
        `<span class="micro-note">RX ${rule.matchPrefix}* → TX ${rule.responseHex}</span>`;
      const del = document.createElement("button");
      del.type = "button";
      del.className = "mini-action danger-mini";
      del.textContent = "删除";
      del.addEventListener("click", () => {
        customApduRules.splice(idx, 1);
        bridge?.saveCustomApduRules?.(JSON.stringify(customApduRules));
        renderCustomApduRules();
      });
      row.append(meta, del);
      list.append(row);
    });
  }

  function refreshHceDebugUi() {
    try { apduLogs = JSON.parse(bridge?.getHceApduLogs?.() || "[]"); } catch { apduLogs = []; }
    try { customApduRules = JSON.parse(bridge?.getCustomApduRules?.() || "[]"); } catch { customApduRules = []; }
    try { customHceAids = JSON.parse(bridge?.getCustomHceAids?.() || "[]"); } catch { customHceAids = []; }
    if (el("hce-custom-apdu-toggle")) {
      el("hce-custom-apdu-toggle").checked = Boolean(bridge?.isCustomApduEnabled?.());
    }
    if (el("hce-custom-aids-input") && customHceAids.length > 0 && !el("hce-custom-aids-input").value.trim()) {
      el("hce-custom-aids-input").value = customHceAids.join("\n");
    }
    renderApduLogs();
    renderCustomApduRules();
  }

  el("hce-sniffer-clear")?.addEventListener("click", () => {
    bridge?.clearHceApduLogs?.();
    apduLogs = [];
    renderApduLogs();
  });

  el("hce-sniffer-copy")?.addEventListener("click", () => {
    const txt = el("hce-sniffer-log")?.textContent || "";
    if (txt) {
      bridge?.copyText?.(txt);
      showToast("已复制 HCE APDU 抓包日志", false);
    }
  });

  el("hce-custom-apdu-toggle")?.addEventListener("change", (e) => {
    bridge?.setCustomApduEnabled?.(e.target.checked);
    showToast(e.target.checked ? "已开启自定义 APDU 应答规则" : "已关闭自定义 APDU 应答", false);
  });

  el("hce-rule-add")?.addEventListener("click", () => {
    const label = (el("hce-rule-label")?.value || "").trim() || "自定义规则";
    const matchPrefix = (el("hce-rule-match")?.value || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase();
    const responseHex = (el("hce-rule-resp")?.value || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase();
    if (matchPrefix.length < 4 || matchPrefix.length % 2 !== 0) {
      return showToast("匹配前缀须为偶数位十六进制（如 00A40400）", true);
    }
    if (responseHex.length < 4 || responseHex.length % 2 !== 0) {
      return showToast("应答报文须包含状态字 SW（如 9000）", true);
    }
    customApduRules.unshift({ label, matchPrefix, responseHex, enabled: true });
    bridge?.saveCustomApduRules?.(JSON.stringify(customApduRules));
    el("hce-rule-match").value = "";
    el("hce-rule-resp").value = "";
    renderCustomApduRules();
    showToast("已添加自定义 APDU 应答规则", false);
  });

  el("hce-aid-apply")?.addEventListener("click", () => {
    const raw = (el("hce-custom-aids-input")?.value || "").trim();
    const list = raw ? raw.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean) : [];
    try {
      const res = JSON.parse(bridge?.setCustomHceAids?.(JSON.stringify(list)) || "{}");
      setStatus("hce-aid-status", res.message || "已更新自定义 AID", res.ok ? "ok" : "error");
    } catch {
      setStatus("hce-aid-status", "注册自定义 AID 异常", "error");
    }
  });

  const RF_PRESETS = {
    m1_1k:   { label: "MIFARE Classic 1K", atqa: "0004", sak: "08", ats: "" },
    m1_4k:   { label: "MIFARE Classic 4K", atqa: "0002", sak: "18", ats: "" },
    ntag215: { label: "NTAG215", atqa: "0044", sak: "00", ats: "" },
    desfire: { label: "MIFARE DESFire", atqa: "0344", sak: "20", ats: "7577810280" },
    cpu:     { label: "CPU 门禁卡", atqa: "0004", sak: "20", ats: "78807002" },
  };

  el("sync-full-rf")?.addEventListener("change", (e) => {
    bridge?.setSyncFullRf?.(e.target.checked);
    showToast(e.target.checked ? "已开启全量射频模拟 (ATQA/SAK/ATS)" : "已关闭全量射频同步", false);
  });

  el("root-rf-presets")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-rf-preset]");
    if (!btn) return;
    const p = RF_PRESETS[btn.dataset.rfPreset];
    if (!p) return;
    if (el("root-rf-atqa")) el("root-rf-atqa").value = p.atqa;
    if (el("root-rf-sak")) el("root-rf-sak").value = p.sak;
    if (el("root-rf-ats")) el("root-rf-ats").value = p.ats;
    if (el("sync-full-rf") && !el("sync-full-rf").checked) {
      el("sync-full-rf").checked = true;
      bridge?.setSyncFullRf?.(true);
    }
    emitHaptic?.(false);
    showToast(`已载入「${p.label}」射频参数模板`, false);
  });

  el("root-rf-apply-btn")?.addEventListener("click", () => {
    const uid = (el("root-rf-uid")?.value || "").trim();
    const atqa = (el("root-rf-atqa")?.value || "").trim();
    const sak = (el("root-rf-sak")?.value || "").trim();
    const ats = (el("root-rf-ats")?.value || "").trim();
    const hexLen = uid.replace(/[^0-9a-fA-F]/g, "").length;
    if (hexLen !== 8 && hexLen !== 14) {
      return showToast("请输入 4 字节（8位）或 7 字节（14位）十六进制 UID", true);
    }
    confirmTask(
      "应用全量射频参数？",
      `将通过无痕 mount --bind 挂载 UID=${uid}${atqa ? ` · ATQA=${atqa}` : ""}${sak ? ` · SAK=${sak}` : ""}${ats ? ` · ATS=${ats}` : ""}，期间 NFC 会重启约 2 秒。`,
      "立即应用",
      () => {
        if (el("sync-full-rf") && !el("sync-full-rf").checked) {
          el("sync-full-rf").checked = true;
          bridge?.setSyncFullRf?.(true);
        }
        bridge?.applyRootUidFullAsync?.("__custom_rf__", uid, sak, atqa, ats);
        showToast("正在挂载全量射频参数…", false);
      }
    );
  });

  registerVaultEvents({
    onProToolResult(res) {
      const tool = res?.tool || activeProTool;
      activeProTool = "";
      syncProButtons();
      const ok = Boolean(res?.ok);
      const msg = res?.message || (ok ? "操作成功" : "操作失败");

      if (tool === "transit_read") {
        if (ok) {
          setStatus("transit-status", "");
          renderAdvTransitResult(res);
        } else {
          setStatus("transit-status", msg, "error");
        }
        return;
      }

      if (tool === "ntag_set_pwd" || tool === "ntag_clear_pwd" || tool === "ntag_verify_pwd") {
        setStatus("ntag-pwd-status", msg, ok ? "ok" : "error");
      } else if (tool === "ntag_dump") {
        setStatus("ntag-page-status", msg, ok ? "ok" : "error");
        if (ok) renderNtagPages(res);
      } else if (tool === "ntag_write_page") {
        setStatus("ntag-page-status", msg, ok ? "ok" : "error");
      } else if (tool === "m1_read") {
        setStatus("m1-status", msg, ok ? "ok" : "error");
        if (ok) renderM1Result(res);
      } else if (tool === "m1_write_cuid" || tool === "m1_write_dump") {
        setStatus("m1-status", msg, ok ? "ok" : "error");
      } else if (tool === "raw_apdu") {
        setStatus("apdu-status", msg, ok ? "ok" : "error");
        if (ok) renderRawApduResult(res);
      }
      if (!ok) showToast(msg, true);
    },

    onUidAutoTag(info) { handleUidAutoTag(info); },

    onMfdFile(res) {
      if (!res || res.cancel) return;
      if (!res.ok) {
        showToast(res.message || "文件操作失败", true);
        return;
      }
      if (res.action === "import" && res.dumpBase64) {
        lastM1DumpB64 = res.dumpBase64;
        lastM1Uid = res.uid || "";
        if (el("m1-cuid-input") && lastM1Uid) el("m1-cuid-input").value = lastM1Uid;
        if (el("m1-export-mfd")) el("m1-export-mfd").disabled = false;
        if (el("m1-write-dump-btn")) el("m1-write-dump-btn").disabled = false;
        setStatus("m1-status", res.message, "ok");
      }
      showToast(res.message || "操作完成", false);
    },

    onApduPacket(pkt) {
      if (!pkt) return;
      apduLogs.push(pkt);
      if (apduLogs.length > 120) apduLogs.shift();
      renderApduLogs();
    },
  });

  renderMultiRecords();
  renderStickerAssets();
  renderUidAutoRules();

  return {
    stopProTools,
    openToolSheet,
    openMultiEditorForCard,
    closeToolSheet,
    isToolSheetOpen: () => toolSheetOpen,
    switchAdvTab,
    renderReadTransitCard,
    clearTransitQueryUi,
    recordStickerWrite,
    lookupStickerAsset,
    renderStickerAssets,
    refreshHceDebugUi,
  };
}
