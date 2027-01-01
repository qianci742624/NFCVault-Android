/**
 * read_controller.mjs — Read/Scan Hero, Create Form, Inline Scenes, Capacity Estimator & Read History.
 * Unidirectional DAG Level 2.
 */
import { bridge, hwState } from "./nfc.mjs";
import { isScopedUnavailableInfo, logError, matchesUnavailableScope, setBinaryStatus } from "./storage.mjs";
import { createHistoryStore } from "./history.mjs";
import { resolveCardUrl } from "./lab.mjs";
import { SCENE_INPUT_IDS } from "./pro_pure.mjs";
import {
  CARD_THEMES,
  CARD_THEME_HEX,
  DEFAULT_BG_STYLE,
  base64ByteLength,
  findExistingCardForScan,
  generateCardId,
  getDefaultCardColor,
  getDefaultCardPattern,
  getDefaultCardTheme,
  hasExplicitDefaultCardColor,
  isHexColor,
  kindLabel,
  nextAutoCardName,
  normalizeBgStyle,
  ndefChangeWarning,
  parseVcardFields,
  normalizeTagUid,
  utf8ByteLength,
} from "./app_state.mjs";

export function createReadController(ctx) {
  const {
    el,
    appState,
    landscapeMedia,
    writeSessionCtrl,
    showToast,
    emitHaptic,
    confirmTask,
    commitCards,
    node,
    dateLabel,
    selectTab,
    selectSplitTab,
    syncSticker,
    renderWallet,
    renderWriteSources,
    renderCreateBgPreview,
    saveCandidate,
    stopWriteModeSafely,
    stopLabTools,
    stopProTools,
    getLabCtrl,
    getProToolsCtrl,
    onBuilderKindChanged,
  } = ctx;

  function setCreateSwatch(theme) {
    const t = String(theme || "").trim();
    if (t && (CARD_THEMES.includes(t) || Object.prototype.hasOwnProperty.call(CARD_THEME_HEX, t) || isHexColor(t))) {
      appState.selectedSwatch = isHexColor(t) ? t.toLowerCase() : t;
    } else {
      appState.selectedSwatch = getDefaultCardTheme(appState.cards);
    }
  }

  function setScanPreviewCompact(compact) {
    appState.scanPreviewCompact = Boolean(compact) && Boolean(appState.scannedData);
    const bar = el("scan-compact-bar");
    const body = el("scan-preview-body");
    if (bar) bar.hidden = !appState.scanPreviewCompact;
    if (body) body.hidden = appState.scanPreviewCompact;
    if (appState.scanPreviewCompact && appState.scannedData && el("scan-compact-text")) {
      if (appState.scannedData.transitInfo?.ok) {
        const tName = getProToolsCtrl()?.buildTransitCardName?.(appState.scannedData.transitInfo) || appState.scannedData.transitInfo.cardName || "智能卡";
        const tUid = appState.scannedData.transitInfo.uidMasked ? ` · ${appState.scannedData.transitInfo.uidMasked}` : "";
        el("scan-compact-text").textContent = `已读：${tName}${tUid}`;
      } else {
        const chip = appState.scannedData.health?.chipFamily || appState.scannedData.chipModel || "NFC 标签";
        const uid = appState.scannedData.uid ? ` · ${appState.scannedData.uid}` : "";
        el("scan-compact-text").textContent = `已读：${chip}${uid}`;
      }
    }
  }

  function syncReadHeroCard() {
    const showPreview = Boolean(appState.scannedData);
    el("scan-preview").hidden = !showPreview;
    el("radar-box").hidden = false;
    if (!showPreview) {
      appState.scanPreviewCompact = false;
      if (el("scan-compact-bar")) el("scan-compact-bar").hidden = true;
      if (el("scan-preview-body")) el("scan-preview-body").hidden = false;
    } else {
      setScanPreviewCompact(appState.scanPreviewCompact);
    }
    syncUidFieldVisibility();
  }

  el("scan-expand-btn")?.addEventListener("click", () => { emitHaptic(false); setScanPreviewCompact(false); });
  el("scan-collapse-btn")?.addEventListener("click", () => { emitHaptic(false); setScanPreviewCompact(true); });
  el("scan-clear-btn")?.addEventListener("click", () => { clearCreateForm(true, true); showToast("已清除已读内容", false); });
  el("scan-body-clear-btn")?.addEventListener("click", () => { clearCreateForm(true, true); showToast("已清除已读内容", false); });
  el("scan-content")?.addEventListener("click", () => {
    el("scan-content")?.classList.toggle("is-expanded");
  });

  function updateScanUi() {
    const on = Boolean(hwState.scanMode);
    const radar = el("radar-box");
    if (radar) {
      radar.classList.toggle("is-scanning", on);
      radar.setAttribute("aria-pressed", String(on));
      radar.setAttribute("aria-disabled", String(!hwState.nfcEnabled));
    }
    syncReadHeroCard();
    if (!hwState.nfcEnabled) {
      el("radar-title").textContent = "系统 NFC 未开启";
      el("radar-sub").textContent = "轻点顶部状态打开系统设置";
      return;
    }
    el("radar-title").textContent = on ? "正在读取" : "等待读取";
    el("radar-sub").textContent = on
      ? "请将标签靠近设备背面，轻点停止读取"
      : "轻点开始读取，将标签靠近设备背面";
  }

  let readScanSeq = 0;
  let activeReadScanSessionId = "";
  let activeReadScanPurpose = "";

  function desiredReadScanPurpose() {
    return appState.currentKind === "uid" ? "read_uid" : "read";
  }

  function resetRejectedScan(silent = false) {
    activeReadScanSessionId = "";
    activeReadScanPurpose = "";
    hwState.scanMode = false;
    updateScanUi();
    if (!silent) {
      setFormStatus("读取未启动，请返回应用后重试", true);
      showToast("读取未启动，请返回应用后重试", true);
    }
  }

  function startScanWithSession(prefix = "read_scan", { silentOnReject = false } = {}) {
    const purpose = desiredReadScanPurpose();
    activeReadScanSessionId = `${prefix}_${++readScanSeq}_${Date.now().toString(36)}`;
    activeReadScanPurpose = purpose;
    hwState.scanMode = true;
    updateScanUi();
    try {
      if (typeof bridge?.startScanSession === "function") {
        if (bridge.startScanSession(activeReadScanSessionId, purpose) === false) {
          resetRejectedScan(silentOnReject);
          return false;
        }
      } else {
        activeReadScanSessionId = "";
        activeReadScanPurpose = "";
        bridge?.setScanMode?.(true);
      }
      return true;
    } catch (err) {
      resetRejectedScan(silentOnReject);
      logError("app.startScanWithSession", err);
      return false;
    }
  }

  function setAutoScanMode(enabled, opts = {}) {
    if (enabled) {
      if (!hwState.nfcEnabled) return false;
      if (hwState.scanMode && activeReadScanSessionId) return true;
      return startScanWithSession("auto_scan", opts);
    }
    activeReadScanSessionId = "";
    activeReadScanPurpose = "";
    if (hwState.scanMode) {
      hwState.scanMode = false;
      updateScanUi();
    }
    try {
      bridge?.setScanMode?.(false);
    } catch (err) {
      logError("app.setAutoScanMode", err);
    }
    return false;
  }

  function toggleScanMode() {
    ctx.cancelPendingRead?.();
    if (!hwState.nfcEnabled) {
      showToast("请先开启系统 NFC", true);
      bridge?.openNfcSettings?.();
      return;
    }
    const next = !hwState.scanMode;
    if (next) {
      if (hwState.writeMode || writeSessionCtrl.isLocked()) {
        if (typeof stopWriteModeSafely === "function") {
          stopWriteModeSafely();
        } else {
          writeSessionCtrl.stop();
          hwState.writeMode = false;
          hwState.writeLabel = "";
          bridge?.stopWriteMode?.();
        }
      }
      stopLabTools?.(true);
      stopProTools?.(true);
      if (!startScanWithSession("read_scan")) return;
    } else {
      activeReadScanSessionId = "";
      activeReadScanPurpose = "";
      hwState.scanMode = false;
      updateScanUi();
      try {
        bridge?.setScanMode?.(false);
      } catch (err) {
        logError("app.toggleScanMode", err);
      }
    }
    emitHaptic(false);
  }



  const BASE_KINDS = new Set(["url", "text", "wifi", "uid"]);
  const INLINE_SCENE_META = {
    "music-tpl": { label: "影音链接", ph: "留空自动提取标题" },
    "app-launch": { label: "App 启动", ph: "如：支付宝扫一扫" },
    "car-nav": { label: "车载导航", ph: "如：导航回家 / 去公司" },
    "move-car": { label: "电话 / 短信", ph: "如：联系电话 / 挪车贴" },
    "bt-oob": { label: "蓝牙配对", ph: "如：书桌音箱 / 车载蓝牙" },
    vcard: { label: "电子名片", ph: "如：张三的名片（留空自动命名）" },
    "smart-home": { label: "智能家居", ph: "如：睡前关灯 / 回家模式" },
    "auto-task": { label: "组合任务", ph: "如：睡前模式 / 车载模式" },
    "pay-link": { label: "付款链接", ph: "如：PayPal 收款 / 咖啡打赏" },
    "quick-link": { label: "搜索 / 社媒", ph: "如：我的主页 / 快捷搜索" },
    "ice-card": { label: "紧急信息", ph: "如：ICE 紧急医疗卡" },
    "print-tag": { label: "3D 打印耗材", ph: "如：PLA Matte Black" },
  };
  const BASE_NAME_PH = {
    url: "如：个人主页 / 快捷深链",
    text: "如：备忘文本 / 房间密码",
    wifi: "如：客厅 Wi-Fi / 访客网络",
    uid: "如：小区门禁卡 / 公司工牌",
  };

  function isInlineSceneKind(k) {
    return Object.prototype.hasOwnProperty.call(INLINE_SCENE_META, k);
  }

  function syncUidFieldVisibility() {
    const grp = el("group-uid");
    if (!grp) return;
    const isUnfilledTransit = Boolean(appState.scannedData?.transitInfo?.ok) && !appState.transitFormFilled;
    grp.hidden = !(appState.currentKind === "uid" || (Boolean(appState.scannedData) && !isUnfilledTransit));
  }

  const vcFields = ["rc-vc-name", "rc-vc-phone", "rc-vc-email", "rc-vc-url"];
  const vcValues = () => vcFields.map(id => (el(id)?.value || "").trim());
  let initialVcard = null;
  // Keep the NDEF source with its own form until reset or a new scan.
  let scanDraft = null;

  function isScannedDataUnmodified() {
    if (appState.editSheetOpen) return false;
    const scan = appState.scannedData;
    if (!scan?.hasNdef || !scan.ndefBase64) return false;
    const kind = appState.currentKind;
    const payload = scan.payloadText || "";
    if (scan.kind === "vcard") {
      return kind === "vcard" && initialVcard?.scan === scan &&
        vcValues().every((v, i) => v === initialVcard.values[i]);
    }
    if (scan.kind === "url") return kind === "url" && (el("input-url")?.value ?? "") === payload;
    if (scan.kind === "text") {
      // The textarea normalizes CRLF to LF. Keep the original bytes on a round trip.
      return kind === "text" && (el("input-text")?.value ?? "") === payload.replace(/\r\n?/g, "\n");
    }
    if (scan.kind === "wifi") {
      return kind === "wifi" && (el("input-ssid")?.value ?? "") === payload &&
        (el("input-pass")?.value ?? "") === (scan.wifiPass || "");
    }
    // Unknown records open with a blank URL field. A typed URL is an explicit edit.
    return kind === "url" && !(el("input-url")?.value ?? "");
  }

  function estimateFormNdefBytes() {
    if (appState.currentKind === "uid") return 0;
    if (isScannedDataUnmodified()) {
      return base64ByteLength(appState.scannedData.ndefBase64);
    }
    if (appState.currentKind === "url") {
      const v = (el("input-url")?.value || "").trim();
      return v ? utf8ByteLength(v) + 7 : 0;
    }
    if (appState.currentKind === "text") {
      const v = (el("input-text")?.value || "").trim();
      return v ? utf8ByteLength(v) + 10 : 0;
    }
    if (appState.currentKind === "wifi") {
      const ssid = el("input-ssid")?.value || "";
      if (!ssid.trim()) return 0;
      const pass = el("input-pass")?.value || "";
      return utf8ByteLength(ssid) + utf8ByteLength(pass) + 58;
    }
    if (appState.currentKind === "music-tpl") {
      const raw = (el("lab-tpl-url")?.value || "").trim();
      if (!raw) return 0;
      const res = getLabCtrl()?.resolveMusicCardTarget?.(raw);
      const uri = res?.finalUri || raw;
      return utf8ByteLength(uri) + 7 + (res?.aarPkg ? utf8ByteLength(res.aarPkg) + 22 : 0);
    }
    if (appState.currentKind === "app-launch") {
      const uri = (el("tpl-app-uri")?.value || "").trim();
      const pkg = (el("tpl-app-pkg")?.value || "").trim();
      if (!uri && !pkg) return 0;
      return (uri ? utf8ByteLength(uri) + 7 : 0) + (pkg ? utf8ByteLength(pkg) + 22 : 0);
    }
    if (appState.currentKind === "car-nav") {
      const dest = (el("tpl-nav-dest")?.value || "").trim();
      const coords = (el("tpl-nav-coords")?.value || "").trim();
      if (!dest && !coords) return 0;
      const navApp = getProToolsCtrl()?.getNavApp?.() || "amap";
      const aarExtra = navApp === "baidu" ? 42 : 0;
      return utf8ByteLength(dest) * 2 + utf8ByteLength(coords) + 64 + aarExtra;
    }
    if (appState.currentKind === "move-car") {
      const phone = (el("tpl-move-phone")?.value || "").trim();
      if (!phone) return 0;
      const body = (getProToolsCtrl()?.getMoveMode?.() === "sms" ? (el("tpl-move-body")?.value || "").trim() : "");
      return utf8ByteLength(phone) + (body ? utf8ByteLength(body) * 2 + 8 : 0) + 12;
    }
    if (appState.currentKind === "bt-oob") {
      const mac = (el("tpl-bt-mac")?.value || "").trim();
      if (!mac) return 0;
      const dev = (el("tpl-bt-devname")?.value || "").trim();
      return 44 + (dev ? utf8ByteLength(dev) + 2 : 0);
    }
    if (appState.currentKind === "vcard") {
      const parts = ["rc-vc-name", "rc-vc-phone", "rc-vc-email", "rc-vc-url"].map((id) => (el(id)?.value || "").trim());
      if (!parts.some(Boolean)) return 0;
      return parts.reduce((s, p) => s + (p ? utf8ByteLength(p) + 14 : 0), 56);
    }
    if (appState.currentKind === "smart-home") {
      const mode = getProToolsCtrl()?.getHomeMode?.() || "shortcut";
      const v = (el(mode === "shortcut" ? "tpl-home-sc-name" : "tpl-home-wh-url")?.value || "").trim();
      if (!v) return 0;
      return (mode === "shortcut" ? utf8ByteLength(v) * 2 + 34 : utf8ByteLength(v) + 7);
    }
    if (appState.currentKind === "auto-task") {
      return getProToolsCtrl()?.hasAutoSteps?.() ? 36 : 0;
    }
    if (appState.currentKind === "pay-link") {
      const h = (el("tpl-pay-handle")?.value || "").trim();
      return h ? utf8ByteLength(h) + 28 : 0;
    }
    if (appState.currentKind === "quick-link") {
      const mode = getProToolsCtrl()?.getQuickLinkMode?.() || "search";
      const v = (el(mode === "social" ? "tpl-ql-handle" : "tpl-ql-query")?.value || "").trim();
      return v ? utf8ByteLength(v) * 2 + 34 : 0;
    }
    if (appState.currentKind === "ice-card") {
      const parts = ["tpl-ice-name", "tpl-ice-medical", "tpl-ice-phone", "tpl-ice-note"].map((id) => (el(id)?.value || "").trim());
      if (!parts.some(Boolean)) return 0;
      return parts.reduce((s, p) => s + (p ? utf8ByteLength(p) + 12 : 0), 34);
    }
    if (appState.currentKind === "print-tag") {
      const any = ["tpl-3d-name", "tpl-3d-brand", "tpl-3d-color", "tpl-3d-nozzle-min", "tpl-3d-nozzle-max", "tpl-3d-bed-min", "tpl-3d-bed-max", "tpl-3d-dia", "tpl-3d-density", "tpl-3d-weight"].some((id) => Boolean((el(id)?.value || "").trim()));
      return any ? 150 : 0;
    }
    return 0;
  }

  function updateFormCapacityHint() {
    const hint = el("form-cap-hint");
    if (!hint) return;
    const bytes = estimateFormNdefBytes();
    if (!bytes || bytes <= 0) {
      hint.hidden = true;
      hint.textContent = "";
      hint.classList.remove("is-warn", "is-danger");
      return;
    }
    hint.hidden = false;
    hint.classList.remove("is-warn", "is-danger");
    if (bytes <= 137) {
      hint.textContent = `约 ${bytes} B · 适配 NTAG213 / 215 / 216`;
    } else if (bytes <= 492) {
      hint.classList.add("is-warn");
      hint.textContent = `约 ${bytes} B · 建议用 NTAG215 / 216 贴纸`;
    } else {
      hint.classList.add("is-danger");
      hint.textContent = `约 ${bytes} B · 容量较大，建议用 NTAG216 或精简内容`;
    }
  }

  function hasReadFormContent() {
    const hasInlineScene = isInlineSceneKind(appState.currentKind) && (
      (appState.currentKind === "music-tpl" && Boolean((el("lab-tpl-url")?.value || "").trim())) ||
      (appState.currentKind === "vcard" && ["rc-vc-name", "rc-vc-phone", "rc-vc-email", "rc-vc-url"].some((id) => Boolean((el(id)?.value || "").trim()))) ||
      Boolean(getProToolsCtrl()?.hasInlineSceneInput?.(appState.currentKind))
    );
    return Boolean(
      appState.scannedData ||
      appState.createBgFile ||
      hasInlineScene ||
      (el("card-name")?.value || "").trim() ||
      (el("input-url")?.value || "").trim() ||
      (el("input-text")?.value || "").trim() ||
      (el("input-ssid")?.value || "").trim() ||
      (el("input-pass")?.value || "") ||
      (el("input-uid")?.value || "").trim()
    );
  }

  function updateClearButtonState() {
    updateFormCapacityHint();
  }

  function clearInlineVcardInputs() {
    for (const id of ["rc-vc-name", "rc-vc-phone", "rc-vc-email", "rc-vc-url"]) {
      if (el(id)) el(id).value = "";
    }
  }

  function resetCreateFormInputs(deleteStagedBg = true) {
    initialVcard = null;
    scanDraft = null;
    for (const id of ["card-name", "input-url", "input-text", "input-ssid", "input-pass", "input-uid"]) {
      if (el(id)) el(id).value = "";
    }
    clearInlineVcardInputs();
    getLabCtrl()?.clearTemplateForm?.("music-tpl");
    for (const sk of ["app-launch", "car-nav", "bt-oob", "move-car", "smart-home", "auto-task", "pay-link", "quick-link", "ice-card", "print-tag"]) {
      getProToolsCtrl()?.clearToolPaneInputs?.(sk);
    }
    if (deleteStagedBg && appState.createBgFile) bridge?.deleteCardImage(appState.createBgFile);
    appState.createBgFile = "";
    appState.createBgStyle = { ...DEFAULT_BG_STYLE };
    renderCreateBgPreview();
  }

  function clearCreateForm(showFeedback = false, deleteStagedBg = true) {
    resetCreateFormInputs(deleteStagedBg);
    appState.scannedData = null;
    appState.transitFormFilled = false;
    appState.scannedWriteDismissed = false;
    appState.scanPreviewCompact = false;
    getProToolsCtrl()?.renderReadTransitCard?.(null);
    if (el("scan-generic-rows")) el("scan-generic-rows").hidden = false;
    syncReadHeroCard();
    setCreateSwatch(getDefaultCardTheme(appState.cards));
    setFormStatus(showFeedback ? "已清除当前填写内容" : "", false);
    updateClearButtonState();
    renderWriteSources();
  }



  const READ_FORM_INPUT_IDS = [
    "card-name", "input-url", "input-text", "input-ssid", "input-pass", "input-uid",
    "lab-tpl-url", "rc-vc-name", "rc-vc-phone", "rc-vc-email", "rc-vc-url",
    ...SCENE_INPUT_IDS,
  ];
  for (const id of READ_FORM_INPUT_IDS) {
    const inp = el(id);
    if (!inp) continue;
    inp.addEventListener("input", updateClearButtonState);
    inp.addEventListener("change", updateClearButtonState);
  }

  // ---------------------------------------------------------------------------
  // 10. Create / Scan Form + Direct Write (Way A)
  // ---------------------------------------------------------------------------
  el("radar-box")?.addEventListener("click", () => toggleScanMode());
  el("radar-box")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      toggleScanMode();
    }
  });

  function clearBuilderKindSelection() {
    for (const btn of document.querySelectorAll(".kind-btn")) {
      btn.classList.remove("is-active");
    }
    for (const tile of document.querySelectorAll(".scene-tile[data-inline-scene]")) {
      tile.classList.remove("is-active");
      tile.setAttribute("aria-pressed", "false");
    }
    el("group-url").hidden = true;
    el("group-text").hidden = true;
    el("group-wifi").hidden = true;
    for (const sk of Object.keys(INLINE_SCENE_META)) {
      const pane = el(`group-scene-${sk}`);
      if (pane) pane.hidden = true;
    }
    if (el("active-scene-chip")) el("active-scene-chip").hidden = true;
    if (el("form-cap-hint")) el("form-cap-hint").hidden = true;
  }

  function setKind(kind, opts = {}) {
    const nextKind = BASE_KINDS.has(kind) || isInlineSceneKind(kind) ? kind : "url";
    const inEdit = Boolean(appState.editSheetOpen);
    if (!inEdit && scanDraft) {
      const source = nextKind === scanDraft.kind ? scanDraft.info : null;
      if (appState.scannedData !== source) {
        if (appState.scannedData === scanDraft.info) {
          scanDraft.uid = el("input-uid").value;
          el("input-uid").value = scanDraft.otherUid;
        } else if (source) {
          scanDraft.otherUid = el("input-uid").value;
          el("input-uid").value = scanDraft.uid;
        }
        appState.scannedData = source;
        appState.scanPreviewCompact = false;
        syncReadHeroCard();
        renderWriteSources();
      }
    }
    appState.currentKind = nextKind;
    const isScene = isInlineSceneKind(nextKind);

    for (const btn of document.querySelectorAll(".kind-btn")) {
      btn.classList.toggle("is-active", !isScene && btn.dataset.kind === nextKind);
    }
    for (const tile of document.querySelectorAll(".scene-tile[data-inline-scene]")) {
      const active = isScene && tile.dataset.inlineScene === nextKind;
      tile.classList.toggle("is-active", active);
      tile.setAttribute("aria-pressed", String(active));
    }

    el("group-url").hidden = nextKind !== "url";
    el("group-text").hidden = nextKind !== "text";
    el("group-wifi").hidden = nextKind !== "wifi";

    for (const sk of Object.keys(INLINE_SCENE_META)) {
      const pane = el(`group-scene-${sk}`);
      if (pane) pane.hidden = nextKind !== sk;
    }

    const chip = el("active-scene-chip");
    const chipLabel = el("active-scene-label");
    if (chip && chipLabel) {
      chip.hidden = !isScene;
      chipLabel.textContent = isScene ? INLINE_SCENE_META[nextKind].label : "";
    }

    const nameInput = inEdit ? el("edit-name") : el("card-name");
    if (nameInput) {
      nameInput.placeholder = isScene
        ? INLINE_SCENE_META[nextKind].ph
        : (BASE_NAME_PH[nextKind] || "如：碰一碰 / 家门禁 / 客厅 Wi-Fi");
    }

    if (inEdit) {
      updateFormCapacityHint();
      if (!opts.silentEditNotify) onBuilderKindChanged?.(nextKind);
      return;
    }

    const writeBtn = el("write-direct-btn");
    if (writeBtn) {
      writeBtn.hidden = nextKind === "uid" && !appState.scannedData?.hasNdef;
    }

    if (isScene && appState.scannedData && !opts.keepExpandedPreview) {
      setScanPreviewCompact(true);
    }

    syncUidFieldVisibility();
    updateClearButtonState();
    if (hwState.scanMode && activeReadScanSessionId && desiredReadScanPurpose() !== activeReadScanPurpose) {
      startScanWithSession("kind_scan", { silentOnReject: true });
    }
  }

  for (const btn of document.querySelectorAll(".kind-btn")) {
    btn.addEventListener("click", () => {
      if (appState.editSheetOpen) {
        emitHaptic(false);
        setKind(btn.dataset.kind);
        return;
      }
      if (btn.dataset.kind === appState.currentKind && !appState.scannedData?.transitInfo?.ok) return;
      if (!scanDraft) {
        appState.scannedData = null;
        appState.transitFormFilled = false;
        getProToolsCtrl()?.renderReadTransitCard?.(null);
        if (el("scan-generic-rows")) el("scan-generic-rows").hidden = false;
        appState.scanPreviewCompact = false;
        syncReadHeroCard();
      }
      setKind(btn.dataset.kind);
    });
  }

  for (const tile of document.querySelectorAll(".scene-tile[data-inline-scene]")) {
    tile.addEventListener("click", () => {
      const key = tile.dataset.inlineScene;
      if (!key) return;
      emitHaptic(false);
      setKind(key);
      if (!appState.editSheetOpen) setFormStatus("", false);
    });
  }

  el("active-scene-chip")?.addEventListener("click", () => {
    emitHaptic(false);
    setKind("url");
  });

  function clearBuilderInputsForEdit() {
    for (const id of ["input-url", "input-text", "input-ssid", "input-pass"]) {
      if (el(id)) el(id).value = "";
    }
    clearInlineVcardInputs();
    getLabCtrl()?.clearTemplateForm?.("music-tpl");
    for (const sk of ["app-launch", "car-nav", "bt-oob", "move-car", "smart-home", "auto-task", "pay-link", "quick-link", "ice-card", "print-tag"]) {
      getProToolsCtrl()?.clearToolPaneInputs?.(sk);
    }
  }

  function captureBuilderDraft() {
    return {
      currentKind: appState.currentKind,
      url: el("input-url")?.value || "",
      text: el("input-text")?.value || "",
      ssid: el("input-ssid")?.value || "",
      pass: el("input-pass")?.value || "",
      vc: vcFields.map((id) => el(id)?.value || ""),
      musicUrl: el("lab-tpl-url")?.value || "",
      musicFetchCover: Boolean(el("lab-tpl-fetch-cover")?.checked),
      scenes: getProToolsCtrl()?.captureSceneSnapshot?.() || null,
    };
  }

  function restoreBuilderDraft(draft) {
    if (!draft) return;
    if (el("input-url")) el("input-url").value = draft.url || "";
    if (el("input-text")) el("input-text").value = draft.text || "";
    if (el("input-ssid")) el("input-ssid").value = draft.ssid || "";
    if (el("input-pass")) el("input-pass").value = draft.pass || "";
    vcFields.forEach((id, i) => {
      if (el(id)) el(id).value = draft.vc?.[i] || "";
    });
    if (el("lab-tpl-url")) el("lab-tpl-url").value = draft.musicUrl || "";
    if (el("lab-tpl-fetch-cover")) el("lab-tpl-fetch-cover").checked = Boolean(draft.musicFetchCover);
    getLabCtrl()?.updateMusicPreview?.();
    if (draft.scenes) getProToolsCtrl()?.restoreSceneSnapshot?.(draft.scenes);
    setKind(draft.currentKind || "url", { keepExpandedPreview: true, silentEditNotify: true });
  }

  function setFormStatus(msg, error = false) {
    setBinaryStatus(el("form-status"), msg, error);
  }

  function buildInlineVcardObject(overrideName = "") {
    const [vcName, vcPhone, vcEmail, vcUrl] = vcValues();
    const preserve = isScannedDataUnmodified();
    if (!preserve && !vcName && !vcPhone && !vcEmail && !vcUrl) {
      setFormStatus("请至少填写一项名片信息", true);
      return null;
    }
    const uidGroup = el("group-uid");
    const uidRes = normalizeTagUid(uidGroup && !uidGroup.hidden ? (el("input-uid")?.value || "") : "", appState.scannedData?.hasNdef ? appState.scannedData.uid : null);
    if (!uidRes.ok) {
      setFormStatus(uidRes.error, true);
      return null;
    }
    const ndefBase64 = preserve ? appState.scannedData.ndefBase64
      : bridge?.encodeVcard?.(vcName, vcPhone, vcEmail, vcUrl) || "";
    if (!ndefBase64) {
      setFormStatus("电子名片编码失败", true);
      return null;
    }
    const summary = [vcName, vcPhone, vcEmail, vcUrl].filter(Boolean).join(" / ") || "电子名片";
    const name = String(overrideName || el("card-name")?.value || "").trim() || (vcName ? `名片 · ${vcName}` : "电子名片");
    return {
      id: generateCardId(),
      name,
      kind: "vcard",
      sceneKind: "vcard",
      summary,
      payloadText: summary,
      wifiPass: "",
      vcName,
      vcPhone,
      vcEmail,
      vcUrl,
      ndefBase64,
      uid: uidRes.uid,
      sak: appState.scannedData?.sak || "",
      techs: appState.scannedData?.techs || "",
      atqa: appState.scannedData?.atqa || "",
      ats: appState.scannedData?.ats || "",
      useCount: 0,
      lastUsedAt: 0,
      pinned: false,
      maxSize: appState.scannedData?.maxSize || 0,
      writable: appState.scannedData?.maxSize ? appState.scannedData.writable : null,
      theme: hasExplicitDefaultCardColor() ? getDefaultCardColor() : "alipay",
      pattern: getDefaultCardPattern(),
      bgImage: appState.createBgFile,
      bgStyle: appState.createBgFile ? normalizeBgStyle(appState.createBgStyle) : null,
      hideInfo: Boolean(appState.scannedData?.transitInfo?.ok),
      createdAt: Date.now(),
    };
  }

  function buildCurrentFormCard() {
    const rawName = el("card-name").value.trim();

    if (appState.currentKind === "music-tpl") {
      return getLabCtrl()?.buildMusicCard?.(rawName) || null;
    }
    if (appState.currentKind === "vcard") {
      return buildInlineVcardObject(rawName);
    }
    if (isInlineSceneKind(appState.currentKind)) {
      return getProToolsCtrl()?.buildInlineSceneCard?.(appState.currentKind, rawName) || null;
    }

    const autoBase = appState.currentKind === "uid" ? "门禁卡" : appState.currentKind === "wifi" ? "Wi-Fi 贴纸" : "NFC 贴纸";
    const name = rawName || nextAutoCardName(autoBase, appState.cards);

    const uidRes = normalizeTagUid(el("group-uid").hidden ? "" : el("input-uid").value, appState.currentKind !== "uid" && appState.scannedData?.hasNdef ? appState.scannedData.uid : null);
    if (!uidRes.ok) { setFormStatus(uidRes.error, true); return null; }
    const uid = uidRes.uid;

    let ndefBase64 = "";
    let kind = appState.currentKind;
    let summary = "";
    let payloadText = "";
    let wifiPass = "";

    if (isScannedDataUnmodified()) {
      const scan = appState.scannedData;
      ndefBase64 = scan.ndefBase64;
      kind = scan.kind || "raw";
      summary = scan.summary || "已克隆 NDEF 数据";
      payloadText = scan.payloadText || "";
      if (kind === "wifi") wifiPass = scan.wifiPass || "";
    } else if (appState.currentKind === "url") {
      const rawUrl = el("input-url").value.trim();
      if (!rawUrl) { setFormStatus("请输入链接地址", true); return null; }
      const url = resolveCardUrl(rawUrl);
      const encoded = bridge?.encodeNdef?.("url", url, "") || "";
      if (!encoded) { setFormStatus("链接 NDEF 编码失败，请检查链接格式", true); return null; }
      ndefBase64 = encoded;
      summary = url;
      payloadText = url;
    } else if (appState.currentKind === "text") {
      const text = el("input-text").value;
      if (!text.trim()) { setFormStatus("请输入文本内容", true); return null; }
      const encoded = bridge?.encodeNdef?.("text", text, "") || "";
      if (!encoded) { setFormStatus("文本 NDEF 编码失败，请检查输入内容", true); return null; }
      ndefBase64 = encoded;
      summary = text;
      payloadText = text;
    } else if (appState.currentKind === "wifi") {
      const ssid = el("input-ssid").value;
      const pass = el("input-pass").value;
      if (!ssid.trim()) { setFormStatus("请输入 Wi-Fi 名称", true); return null; }
      const encoded = bridge?.encodeNdef?.("wifi", ssid, pass) || "";
      if (!encoded) { setFormStatus("Wi-Fi NDEF 编码失败，请检查名称与密码", true); return null; }
      ndefBase64 = encoded;
      summary = `Wi-Fi · ${ssid}`;
      payloadText = ssid;
      wifiPass = pass;
    } else {
      if (!uid) { setFormStatus("纯 UID 模式请先读取贴纸或输入卡号", true); return null; }
      summary = `静态卡号 · ${uid}`;
    }

    return {
      id: generateCardId(),
      name,
      kind,
      summary,
      payloadText,
      wifiPass,
      ndefBase64,
      uid,
      sak: appState.scannedData?.sak || "",
      techs: appState.scannedData?.techs || "",
      atqa: appState.scannedData?.atqa || "",
      ats: appState.scannedData?.ats || "",
      useCount: 0,
      lastUsedAt: 0,
      pinned: false,
      maxSize: appState.scannedData?.maxSize || 0,
      writable: appState.scannedData?.maxSize ? appState.scannedData.writable : null,
      theme: appState.selectedSwatch || getDefaultCardTheme(appState.cards),
      pattern: getDefaultCardPattern(),
      bgImage: appState.createBgFile,
      bgStyle: appState.createBgFile ? normalizeBgStyle(appState.createBgStyle) : null,
      hideInfo: false,
      createdAt: Date.now(),
    };
  }

  function withScanCheck(card, label, proceed) {
    if (isInlineSceneKind(appState.currentKind) && appState.currentKind !== "vcard") return proceed();
    const source = appState.scannedData;
    const warn = ndefChangeWarning(source?.ndefBase64, card.ndefBase64);
    if (!warn) return proceed();
    confirmTask("确认更改贴纸内容", warn, label, () => {
      if (appState.scannedData !== source) return setFormStatus("读取内容已变化，请重新确认", true);
      proceed();
    }, true);
  }

  el("card-form").addEventListener("submit", (e) => {
    e.preventDefault();
    setFormStatus("", false);
    const card = buildCurrentFormCard();
    if (!card) return;
    const fromMusic = appState.currentKind === "music-tpl";
    const fromScene = isInlineSceneKind(appState.currentKind);
    withScanCheck(card, "继续保存", () => saveCandidate(card, {
      onSaved(savedCard) {
        if (fromMusic && savedCard) getLabCtrl()?.maybeFetchMusicCover?.(savedCard, "", card.id);
      },
      keepDraftIfRemember: fromScene,
    }));
  });

  el("write-direct-btn")?.addEventListener("click", () => {
    setFormStatus("", false);
    if (appState.currentKind === "uid" && !appState.scannedData?.hasNdef) {
      return showToast("纯 UID 卡片无法写入普通贴纸，请使用 M1 / CUID 写卡或保存到卡包", true);
    }
    if (isScannedDataUnmodified()) {
      appState.pendingStickerSync = null;
      appState.scannedWriteDismissed = false;
      appState.selectedWriteSourceId = "__scanned__";
      renderWriteSources();
      if (landscapeMedia.matches) selectSplitTab("write", true, true);
      else selectTab("write", true, true);
      showToast("已载入临时卡片，将标签靠近设备背面即可写入", false);
      return;
    }

    const card = buildCurrentFormCard();
    if (!card || !card.ndefBase64) return;
    withScanCheck(card, "继续写入", () => writePreparedCard(card));
  });

  function writePreparedCard(card) {
    if (appState.currentKind === "auto-task") {
      const ok = commitCards((list) => {
        list.unshift(card);
        return list;
      });
      if (!ok) return;
      renderWallet();
      renderWriteSources();
      if (!appState.userSettings.rememberTemplateDraft) clearCreateForm(false, false);
      appState.pendingStickerSync = null;
      appState.selectedWriteSourceId = card.id;
      if (landscapeMedia.matches) selectSplitTab("write", true, true);
      else selectTab("write", true, true);
      showToast(`已保存组合任务「${card.name}」，将标签靠近设备背面即可写入`, false);
      return;
    }

    appState.writeDraft = {
      id: "__draft__",
      name: card.name || "临时卡片",
      sub: card.summary || card.payloadText || "临时 NDEF 数据",
      theme: card.theme || getDefaultCardTheme(appState.cards),
      size: base64ByteLength(card.ndefBase64),
      writable: true,
      ndefBase64: card.ndefBase64,
    };
    appState.pendingStickerSync = null;
    appState.selectedWriteSourceId = appState.writeDraft.id;
    el("write-result-bar").hidden = true;
    renderWriteSources();
    if (landscapeMedia.matches) selectSplitTab("write", true, true);
    else selectTab("write", true, true);
    showToast(`已载入临时卡片「${appState.writeDraft.name}」，将标签靠近设备背面即可写入`, false);
  }

  const historyStore = createHistoryStore();
  function paintCount() {
    const pill = el("history-count");
    if (pill) pill.textContent = historyStore.enabled ? (historyStore.entries.length + " 条") : "已暂停";
    renderInlineHistory();
  }

  function applyScannedInfoToForm(info, fromHistory = false) {
    if (!info) return;
    resetCreateFormInputs(true);
    appState.scannedData = info;
    appState.scannedWriteDismissed = false;
    appState.scanPreviewCompact = false;
    syncReadHeroCard();

    const isTransitOrBank = Boolean(info.transitInfo?.ok);
    appState.transitFormFilled = false;
    getProToolsCtrl()?.renderReadTransitCard?.(isTransitOrBank ? info.transitInfo : null);
    const genericRows = el("scan-generic-rows");
    if (genericRows) genericRows.hidden = isTransitOrBank;
    if (isTransitOrBank) {
      syncUidFieldVisibility();
      setFormStatus("已离线识别卡片（敏感信息已脱敏），如需存卡请点「填充到表单」", false);
      updateClearButtonState();
      renderWriteSources();
      return;
    }

    const h = info?.health && typeof info.health === "object" ? info.health : null;
    const warns = Array.isArray(h?.warnings) ? h.warnings : [];
    const isPwdProtected = Boolean(h?.score === "受保护" || warns.some((w) => String(w).includes("密码保护")));

    const healthTop = el("scan-health-top");
    const chipEl = el("scan-chip-name");
    const badgesEl = el("scan-badges");
    if (healthTop && chipEl && badgesEl) {
      healthTop.hidden = false;
      chipEl.textContent = h?.chipFamily || info.chipModel || "NFC 标签";
      badgesEl.replaceChildren();
      const addBadge = (txt, warn = false) => {
        const s = document.createElement("span");
        s.className = "lab-badge" + (warn ? " is-warn" : "");
        s.textContent = txt;
        badgesEl.append(s);
      };
      if (info.maxSize > 0) {
        if (!info.writable) {
          addBadge("已只读锁死", true);
        } else if (isPwdProtected) {
          addBadge("已设密码保护", true);
        } else {
          addBadge("可写入", false);
          if (info.canMakeReadOnly) addBadge("支持锁定", false);
        }
      } else if (info.transitInfo?.ok) {
        addBadge(info.transitInfo.cardKind === "bank" ? "芯片银行卡" : "交通卡");
      } else if (info.isM1) {
        addBadge("M1 门禁/扇区卡");
      }
      const cnt = typeof h?.counter === "number" && h.counter >= 0
        ? h.counter
        : (typeof info.nfcCounter === "number" && info.nfcCounter >= 0 ? info.nfcCounter : -1);
      if (cnt >= 0) {
        addBadge(`已扫 ${cnt} 次`);
      }
    }

    const capWrap = el("scan-cap-wrap");
    if (capWrap) {
      const used = Number(h?.capacityUsed ?? info.ndefSize) || 0;
      const max = Number(h?.capacityMax ?? info.maxSize) || 0;
      const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
      capWrap.hidden = max <= 0;
      if (max > 0) {
        el("scan-cap-text").textContent = `${used} / ${max} B (${pct}%)`;
        const fill = el("scan-cap-fill");
        fill.style.width = `${pct}%`;
        fill.classList.toggle("is-warn", pct >= 75 && pct < 92);
        fill.classList.toggle("is-danger", pct >= 92);
      }
    }

    const ctxWrap = el("scan-ctx-actions");
    const btnM1 = el("scan-ctx-m1");
    const btnNtagPwd = el("scan-ctx-ntag-pwd");
    const btnNtagPages = el("scan-ctx-ntag-pages");
    if (ctxWrap && btnM1 && btnNtagPwd && btnNtagPages) {
      const showM1 = Boolean(info.isM1);
      const showNtag = Boolean(info.isNtag);
      btnM1.hidden = !showM1;
      btnNtagPwd.hidden = !showNtag;
      btnNtagPages.hidden = !showNtag;
      ctxWrap.hidden = !showM1 && !showNtag;
    }

    el("scan-uid").textContent = info.uid || "未读取";
    const techParts = [info.techs, info.sak ? `SAK ${info.sak}` : "", h?.magicType && h.magicType !== "普通 NTAG / Type 2 贴纸" ? h.magicType : ""].filter(Boolean);
    el("scan-tech").textContent = techParts.join(" · ") || "—";
    const contentEl = el("scan-content");
    if (contentEl) {
      contentEl.textContent = info.hasNdef ? info.summary : "无 NDEF 内容（空白贴纸或纯 UID 卡）";
      contentEl.classList.remove("is-expanded");
    }

    const hw = el("scan-health-warn");
    if (hw) {
      hw.hidden = warns.length === 0;
      hw.textContent = warns.join("；");
    }

    const assetBar = el("scan-asset-bar");
    const assetTxt = el("scan-asset-text");
    const assetBtn = el("scan-asset-sync");
    if (assetBar && assetTxt && assetBtn) {
      const asset = info.uid && getProToolsCtrl() ? getProToolsCtrl().lookupStickerAsset(info.uid, fromHistory ? null : info) : null;
      if (asset && asset.card) {
        assetBar.hidden = false;
        if (fromHistory) {
          assetTxt.textContent = `已关联卡包「${asset.card.name}」· 历史记录，请重新贴近核对`;
        } else if (asset.syncReason === "no_payload") {
          assetTxt.textContent = `已关联卡包「${asset.card.name}」· 原卡无可核对的 NDEF 内容`;
        } else if (asset.syncReason === "read_error") {
          assetTxt.textContent = `已关联卡包「${asset.card.name}」· 本次未能读取标签内容，请重新贴近`;
        } else if (asset.syncReason === "tag_empty") {
          assetTxt.textContent = `已关联卡包「${asset.card.name}」· 标签当前无内容，待同步`;
        } else if (asset.syncReason === "tag_modified") {
          assetTxt.textContent = `已关联卡包「${asset.card.name}」· 实读内容与卡包不一致，待同步`;
        } else if (asset.outOfSync) {
          assetTxt.textContent = `已关联卡包「${asset.card.name}」· 卡包内容已更新，待同步`;
        } else {
          assetTxt.textContent = `已关联卡包「${asset.card.name}」· 实读核对一致`;
        }
        assetBtn.hidden = fromHistory || !asset.outOfSync;
        assetBtn.onclick = assetBtn.hidden ? null : () => {
          syncSticker(asset.card.id, {
            uid: info.uid || "",
            maxSize: Number(info.maxSize) || 0,
            writable: info.maxSize > 0 ? Boolean(info.writable) : null,
          });
        };
      } else {
        assetBar.hidden = true;
        assetBtn.hidden = true;
        assetBtn.onclick = null;
      }
    }

    const dup = findExistingCardForScan(info, appState.cards);
    const diagEl = el("scan-diag");
    if (diagEl) {
      const diagText = dup ? `卡包中已有相同卡片「${dup.name}」` : "";
      diagEl.textContent = diagText;
      diagEl.hidden = !diagText;
    }

    el("input-uid").value = info.uid || "";
    if (info.hasNdef) {
      if (info.kind === "url") { setKind("url", { keepExpandedPreview: true }); el("input-url").value = info.payloadText || ""; }
      else if (info.kind === "vcard") {
        setKind("vcard", { keepExpandedPreview: true });
        const raw = String(info.payloadText || "");
        const fields = parseVcardFields(raw);
        for (const key of ["name", "phone", "email", "url"]) {
          const input = el("rc-vc-" + key);
          if (input) input.value = fields[key];
        }
        initialVcard = { scan: info, values: vcValues() };
      }
      else if (info.kind === "text") { setKind("text", { keepExpandedPreview: true }); el("input-text").value = info.payloadText || ""; }
      else if (info.kind === "wifi") {
        setKind("wifi", { keepExpandedPreview: true });
        let scannedWifiPass = info.wifiPass || "";
        if (!scannedWifiPass && info.ndefBase64) {
          try { scannedWifiPass = bridge?.extractWifiPass?.(info.ndefBase64) || ""; } catch (err) { logError("read.extractWifiPass", err); }
        }
        if (scannedWifiPass && appState.scannedData) appState.scannedData.wifiPass = scannedWifiPass;
        el("input-ssid").value = info.payloadText || "";
        el("input-pass").value = scannedWifiPass;
      }
      else { setKind("url", { keepExpandedPreview: true }); }
    } else {
      setKind("uid", { keepExpandedPreview: true });
    }

    if (info.hasNdef && info.ndefBase64) {
      scanDraft = { info, kind: appState.currentKind, uid: el("input-uid").value, otherUid: "" };
    }
    if (fromHistory || !el("card-name").value.trim()) {
      const uidPrefix = info.isM1
        ? "M1 门禁卡"
        : (info.isNtag && h?.chipFamily ? `${h.chipFamily.replace(/^NXP\s+/i, "")} 标签` : "门禁卡");
      el("card-name").value = info.hasNdef
        ? (info.kind === "wifi" ? (info.payloadText || nextAutoCardName("Wi-Fi 贴纸", appState.cards)) : nextAutoCardName("NFC 贴纸", appState.cards))
        : nextAutoCardName(uidPrefix, appState.cards);
    }
    const msg = fromHistory
      ? (dup ? `已从历史回填（卡包中已有「${dup.name}」）` : "已从历史回填，可保存或直接写入")
      : (dup ? `已读取并停止扫描（卡包中已有「${dup.name}」）` : "已读取并自动停止扫描，可保存或直接写入");
    setFormStatus(msg, false);
    updateClearButtonState();
    renderWriteSources();
  }

  function recordRead(info) {
    if (!info || info.transitInfo?.ok || (!info.uid && !info.hasNdef)) return;
    historyStore.record(info);
    paintCount();
  }
  let readHistoryExpanded = false;

  function applyReadHistoryExpanded(expanded) {
    readHistoryExpanded = Boolean(expanded);
    const sec = el("read-history-section");
    const wrap = el("read-history-collapse");
    const btn = el("read-history-toggle");
    sec?.classList.toggle("is-collapsed", !readHistoryExpanded);
    wrap?.classList.toggle("is-collapsed", !readHistoryExpanded);
    wrap?.setAttribute("aria-hidden", String(!readHistoryExpanded));
    if (btn) {
      btn.setAttribute("aria-expanded", String(readHistoryExpanded));
      btn.textContent = readHistoryExpanded ? "隐藏 ▴" : "展开 ▾";
    }
  }

  function renderInlineHistory() {
    const list = el("read-history-list");
    const empty = el("read-history-empty");
    const pauseBtn = el("history-pause-btn");
    const clearBtn = el("history-clear-btn");
    if (pauseBtn) pauseBtn.textContent = historyStore.enabled ? "暂停记录" : "继续记录";
    if (clearBtn) clearBtn.hidden = historyStore.entries.length === 0;
    if (!list) return;
    list.replaceChildren();
    if (empty) empty.hidden = historyStore.entries.length > 0;
    for (const item of historyStore.entries) {
      const snap = historyStore.getSessionSnapshot(item.id);
      const canRefill = Boolean(snap && (snap.uid || snap.hasNdef));
      const entry = node("div", undefined, canRefill ? "log-entry is-clickable" : "log-entry");
      const main = node("div", undefined, "log-entry-main");
      const titleText = kindLabel(item.kind) + (item.uidMasked ? "  ·  " + item.uidMasked : "");
      const techLine = [item.tech, item.size ? item.size + " B" : ""].filter(Boolean).join(" · ");
      main.append(node("strong", titleText));
      if (techLine) main.append(node("small", techLine));
      main.append(node("small", dateLabel(item.time)));
      entry.append(main);
      if (canRefill) {
        entry.append(node("span", "回填 ›", "log-entry-act"));
        entry.onclick = () => {
          applyScannedInfoToForm(snap, true);
          showToast("已从读取历史回填表单");
        };
      }
      list.append(entry);
    }
  }

  el("read-history-toggle")?.addEventListener("click", () => {
    emitHaptic(false);
    applyReadHistoryExpanded(!readHistoryExpanded);
  });
  el("history-pause-btn")?.addEventListener("click", () => {
    historyStore.setEnabled(!historyStore.enabled);
    paintCount();
  });
  el("history-clear-btn")?.addEventListener("click", () => {
    confirmTask("清空读取历史", "不会删除卡包中的卡片。", "清空", () => {
      historyStore.clear();
      paintCount();
      showToast("已清空读取历史", false);
    }, true);
  });
  applyReadHistoryExpanded(false);
  paintCount();

  el("scan-ctx-m1")?.addEventListener("click", () => {
    getProToolsCtrl()?.openToolSheet?.("m1");
  });
  el("scan-ctx-ntag-pwd")?.addEventListener("click", () => {
    getProToolsCtrl()?.openToolSheet?.("ntag-pwd");
  });
  el("scan-ctx-ntag-pages")?.addEventListener("click", () => {
    getProToolsCtrl()?.openToolSheet?.("geek-ntag");
  });

  return {
    setCreateSwatch,
    setScanPreviewCompact,
    syncReadHeroCard,
    updateScanUi,
    toggleScanMode,
    setAutoScanMode,
    isInlineSceneKind,
    syncUidFieldVisibility,
    isScannedDataUnmodified,
    estimateFormNdefBytes,
    updateFormCapacityHint,
    hasReadFormContent,
    updateClearButtonState,
    clearInlineVcardInputs,
    resetCreateFormInputs,
    clearCreateForm,
    setKind,
    clearBuilderKindSelection,
    clearBuilderInputsForEdit,
    captureBuilderDraft,
    restoreBuilderDraft,
    setFormStatus,
    buildInlineVcardObject,
    buildCurrentFormCard,
    applyScannedInfoToForm,
    historyStore,
    paintCount,
    recordRead,
    applyReadHistoryExpanded,
    renderInlineHistory,
    getActiveReadScanSessionId: () => activeReadScanSessionId,
    clearActiveReadScanSessionId: () => {
      activeReadScanSessionId = "";
      activeReadScanPurpose = "";
    },
    handleReaderUnavailable(info) {
      const hasScoped = isScopedUnavailableInfo(info);
      if (hasScoped) {
        if (!matchesUnavailableScope(info, {
          modes: ["read"],
          sessionKey: "scanSessionId",
          activeSessionId: activeReadScanSessionId,
        })) {
          return false;
        }
        if (!info.scanSessionId && !hwState.scanMode) return false;
      }
      activeReadScanSessionId = "";
      activeReadScanPurpose = "";
      hwState.scanMode = false;
      updateScanUi();
      return true;
    },
  };
}
