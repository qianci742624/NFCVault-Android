const bridge = window.NFCVault;
const THEME_KEY = "nfcvault-theme";
const rootEl = document.documentElement;
const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");
const landscapeMedia = window.matchMedia("(min-width: 720px), (orientation: landscape) and (min-width: 560px)");

const el = (id) => document.getElementById(id);

let cards = [];
let currentTab = "cards";
let currentKind = "url";
let selectedSwatch = "obsidian";
let editSwatch = "obsidian";
let scannedData = null;
let editingCardId = null;

let hwState = {
  nfcSupported: true,
  nfcEnabled: true,
  scanMode: false,
  listenOnly: false,
  lastApduStatus: "",
  activeHceId: "",
  activeRootCardId: "",
  activeRootUid: "",
  deviceModel: "",
};

// ---------------------------------------------------------------------------
// 1. Theme & Insets
// ---------------------------------------------------------------------------
const themeButtons = [...document.querySelectorAll(".theme-btn")];

function applyTheme(mode, persist = true) {
  const valid = mode === "light" || mode === "dark" ? mode : "auto";
  rootEl.setAttribute("data-theme", valid);
  for (const btn of themeButtons) {
    btn.setAttribute("aria-pressed", String(btn.dataset.themeValue === valid));
  }
  if (persist) {
    try { localStorage.setItem(THEME_KEY, valid); } catch {}
  }
  const isDark = valid === "dark" || (valid === "auto" && darkMedia.matches);
  try { bridge?.onThemeChanged?.(valid, isDark); } catch {}
}

let initTheme = "auto";
try { initTheme = localStorage.getItem(THEME_KEY) || "auto"; } catch {}
applyTheme(initTheme, false);

for (const btn of themeButtons) {
  btn.addEventListener("click", () => applyTheme(btn.dataset.themeValue));
}
darkMedia.addEventListener("change", () => {
  if (rootEl.getAttribute("data-theme") === "auto") applyTheme("auto", false);
});

window.__vaultApplyInsets = (top, right, bottom, left) => {
  rootEl.style.setProperty("--safe-top", top + "px");
  rootEl.style.setProperty("--safe-right", right + "px");
  rootEl.style.setProperty("--safe-bottom", bottom + "px");
  rootEl.style.setProperty("--safe-left", left + "px");
};

// ---------------------------------------------------------------------------
// 2. 2-Tab Navigation + Auto Scan Mode on「录入」Tab (Zero External App Jump)
// ---------------------------------------------------------------------------
const dockButtons = [...document.querySelectorAll(".dock-btn")];
const tabPanels = [...document.querySelectorAll(".tab-panel")];

function selectTab(name) {
  currentTab = name === "add" ? "add" : "cards";
  for (const btn of dockButtons) {
    const active = btn.dataset.tab === currentTab;
    btn.classList.toggle("is-active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  }
  for (const p of tabPanels) {
    p.classList.toggle("is-active", p.dataset.panel === currentTab);
  }

  // Portrait: entering「录入」automatically enables ReaderMode so tapping any sticker
  // is captured cleanly by our app and NEVER launches Alipay/browser.
  // Returning to「卡包」automatically disables ReaderMode so HCE resumes immediately.
  if (!landscapeMedia.matches) {
    bridge?.setScanMode(currentTab === "add");
  } else if (currentTab === "add" && !hwState.activeHceId) {
    bridge?.setScanMode(true);
  }
  window.scrollTo({ top: 0, behavior: "instant" });
}

for (const btn of dockButtons) {
  btn.addEventListener("click", () => selectTab(btn.dataset.tab));
}
el("empty-go-scan").addEventListener("click", () => {
  selectTab("add");
  bridge?.setScanMode(true);
});

// ---------------------------------------------------------------------------
// 3. Persistence & Helper
// ---------------------------------------------------------------------------
function loadCards() {
  try {
    const raw = bridge?.getCardsJson?.() || localStorage.getItem("nfcvault-cards") || "[]";
    const parsed = JSON.parse(raw);
    cards = Array.isArray(parsed) ? parsed : [];
  } catch {
    cards = [];
  }
}

function saveCards() {
  const json = JSON.stringify(cards);
  try {
    if (bridge?.saveCardsJson) bridge.saveCardsJson(json);
    else localStorage.setItem("nfcvault-cards", json);
  } catch {}
}

function kindLabel(kind) {
  switch (kind) {
    case "url": return "网址";
    case "text": return "文本";
    case "wifi": return "Wi-Fi";
    case "raw": return "NDEF";
    default: return "UID";
  }
}

function normalizeUidInput(raw) {
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return { ok: true, uid: "" };
  const clean = trimmed.replace(/[^0-9A-F]/g, "");
  if (![8, 14, 20].includes(clean.length)) {
    return { ok: false, error: "UID 须为 4 字节（8 位）或 7 字节（14 位）十六进制" };
  }
  return { ok: true, uid: clean.match(/.{2}/g).join(":") };
}

function createWaveSvg() {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("class", "nfc-wave-icon");
  svg.setAttribute("aria-hidden", "true");
  for (const d of ["M7.5 9.5a5.5 5.5 0 0 1 0 5", "M11.5 7a9.5 9.5 0 0 1 0 10", "M15.5 4.5a13.5 13.5 0 0 1 0 15"]) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

// ---------------------------------------------------------------------------
// 4. Unified Tap (Simulate) & Long-Press (Edit) Gesture Binding
// ---------------------------------------------------------------------------
function bindCardGestures(element, onTap, onLongPress) {
  let timer = null;
  let longPressed = false;
  let moved = false;
  let startX = 0;
  let startY = 0;

  const clear = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    element.classList.remove("is-pressing");
  };

  element.addEventListener("pointerdown", (e) => {
    if (e.button && e.button !== 0) return;
    if (e.target.closest("button")) return;
    longPressed = false;
    moved = false;
    startX = e.clientX;
    startY = e.clientY;
    element.classList.add("is-pressing");
    timer = setTimeout(() => {
      longPressed = true;
      timer = null;
      element.classList.remove("is-pressing");
      try { bridge?.triggerHaptic?.(true); } catch {}
      onLongPress();
    }, 440);
  });

  element.addEventListener("pointermove", (e) => {
    if (Math.abs(e.clientX - startX) > 10 || Math.abs(e.clientY - startY) > 10) {
      moved = true;
      clear();
    }
  });

  element.addEventListener("pointerup", (e) => {
    if (e.target.closest("button")) { clear(); return; }
    const wasLong = longPressed;
    const wasMoved = moved;
    clear();
    if (!wasLong && !wasMoved && onTap) {
      onTap();
    }
  });

  element.addEventListener("pointercancel", clear);
  element.addEventListener("contextmenu", (e) => e.preventDefault());
}

function activateCardDirect(card) {
  if (!card) return;
  hwState.lastApduStatus = "";
  if (card.ndefBase64) {
    bridge?.activateHceCard(card.id, card.ndefBase64);
  } else if (card.uid) {
    setRootStatus(`正在通过 Root 模拟 UID ${card.uid}…`, false);
    bridge?.applyRootUidAsync(card.id, card.uid, card.sak || "");
  } else {
    openEditSheet(card.id);
  }
}

// ---------------------------------------------------------------------------
// 5. Render Active Hero Pass & Google Wallet Stacked Deck
// ---------------------------------------------------------------------------
function getActiveCard() {
  return cards.find((c) => c.id === hwState.activeHceId)
    || cards.find((c) => c.id === hwState.activeRootCardId)
    || null;
}

function renderWallet() {
  el("card-count").textContent = `${cards.length} 张`;
  el("empty-state").hidden = cards.length > 0;
  el("wallet-tip").hidden = cards.length === 0;

  const activeCard = getActiveCard();
  const hceCard = cards.find((c) => c.id === hwState.activeHceId);
  const rootCard = cards.find((c) => c.id === hwState.activeRootCardId);
  const stage = el("active-stage");

  if (activeCard || hwState.activeRootUid) {
    stage.hidden = false;
    stage.dataset.cardTheme = activeCard?.theme || "sage";

    const both = Boolean(hceCard && rootCard && hceCard.id === rootCard.id);
    if (both) el("stage-mode-label").textContent = "HCE + Root UID 模拟中";
    else if (hceCard) el("stage-mode-label").textContent = "HCE 模拟中";
    else el("stage-mode-label").textContent = "Root UID 已生效";

    el("stage-title").textContent = activeCard ? activeCard.name : "静态 UID";
    el("stage-sub").textContent = activeCard
      ? (activeCard.summary || activeCard.uid || "—")
      : hwState.activeRootUid;

    el("stage-hint").textContent = hceCard
      ? (hwState.lastApduStatus || (hwState.listenOnly ? "纯被读模式已启用 · 贴近另一部手机" : "将手机背面贴近读卡器或另一部手机"))
      : `当前已锁定 UID：${hwState.activeRootUid}`;

    const uidBtn = el("stage-uid-btn");
    if (activeCard?.uid) {
      uidBtn.hidden = false;
      const uidActive = activeCard.id === hwState.activeRootCardId;
      uidBtn.dataset.active = String(uidActive);
      uidBtn.textContent = uidActive ? "UID ✓" : "切 UID";
    } else {
      uidBtn.hidden = true;
    }
    el("stage-edit-btn").hidden = !activeCard;
  } else {
    stage.hidden = true;
  }

  // Render remaining cards in the overlapping Google Wallet stack
  const stack = el("wallet-stack");
  stack.replaceChildren();
  const stackedCards = activeCard ? cards.filter((c) => c.id !== activeCard.id) : cards;

  stackedCards.forEach((card, idx) => {
    const item = document.createElement("div");
    item.className = "wallet-card";
    item.setAttribute("role", "button");
    item.setAttribute("tabindex", "0");
    item.dataset.cardTheme = card.theme || "obsidian";
    item.style.zIndex = String(idx + 1);

    const head = document.createElement("div");
    head.className = "wallet-card-header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "wallet-card-title-wrap";

    const meta = document.createElement("div");
    meta.className = "wallet-card-meta";
    const pill = document.createElement("span");
    pill.className = "card-kind-pill";
    pill.textContent = kindLabel(card.kind);
    meta.append(pill);

    const nameEl = document.createElement("div");
    nameEl.className = "wallet-card-name";
    nameEl.textContent = card.name;

    titleWrap.append(meta, nameEl);
    head.append(titleWrap, createWaveSvg());

    const foot = document.createElement("div");
    foot.className = "wallet-card-foot";
    const sum = document.createElement("span");
    sum.className = "wallet-card-summary";
    sum.textContent = card.summary || (card.uid ? "静态 UID 卡片" : "—");
    foot.append(sum);
    if (card.uid) {
      const uidEl = document.createElement("span");
      uidEl.className = "wallet-card-uid";
      uidEl.textContent = card.uid;
      foot.append(uidEl);
    }

    item.append(head, foot);
    bindCardGestures(
      item,
      () => activateCardDirect(card),
      () => openEditSheet(card.id)
    );
    stack.append(item);
  });
}

// Long-press on the active Hero Pass also opens Edit Sheet
bindCardGestures(
  el("active-stage"),
  null,
  () => {
    const active = getActiveCard();
    if (active) openEditSheet(active.id);
  }
);

el("stage-stop").addEventListener("click", () => {
  hwState.lastApduStatus = "";
  if (hwState.activeHceId) bridge?.stopHceEmulation();
  if (hwState.activeRootUid) {
    setRootStatus("正在还原系统默认 UID…", false);
    bridge?.restoreRootUidAsync();
  }
});

el("stage-edit-btn").addEventListener("click", () => {
  const active = getActiveCard();
  if (active) openEditSheet(active.id);
});

el("stage-uid-btn").addEventListener("click", () => {
  const active = getActiveCard();
  if (!active || !active.uid) return;
  if (active.id === hwState.activeRootCardId) {
    setRootStatus("正在还原系统默认 UID…", false);
    bridge?.restoreRootUidAsync();
  } else {
    setRootStatus(`正在写入静态 UID ${active.uid}…`, false);
    bridge?.applyRootUidAsync(active.id, active.uid, active.sak || "");
  }
});

// ---------------------------------------------------------------------------
// 6. Scan & Add Form (Keep ReaderMode Active While Scanning — Zero App Jump)
// ---------------------------------------------------------------------------
function updateScanUi() {
  const on = Boolean(hwState.scanMode);
  const toggleBtn = el("scan-toggle");
  const radar = el("radar-box");
  toggleBtn.textContent = on ? "感应中" : "开启扫卡";
  toggleBtn.classList.toggle("is-scanning", on);
  radar.classList.toggle("is-scanning", on);
  el("radar-title").textContent = on ? "请直接贴近 NFC 贴纸" : "扫卡已暂停";
  el("radar-sub").textContent = on
    ? "已拦截系统跳转，贴近手机背面即可安静读取"
    : "点击右上角「开启扫卡」恢复贴纸感应";
}

el("scan-toggle").addEventListener("click", () => {
  bridge?.setScanMode(!hwState.scanMode);
});

function setKind(kind) {
  currentKind = kind;
  for (const btn of document.querySelectorAll(".kind-btn")) {
    btn.classList.toggle("is-active", btn.dataset.kind === kind);
  }
  el("group-url").hidden = kind !== "url";
  el("group-text").hidden = kind !== "text";
  el("group-wifi").hidden = kind !== "wifi";
}

for (const btn of document.querySelectorAll(".kind-btn")) {
  btn.addEventListener("click", () => {
    scannedData = null;
    el("scan-preview").hidden = true;
    setKind(btn.dataset.kind);
  });
}

for (const sw of document.querySelectorAll("#create-swatches .swatch")) {
  sw.addEventListener("click", () => {
    selectedSwatch = sw.dataset.themeCard;
    for (const s of document.querySelectorAll("#create-swatches .swatch")) {
      s.classList.toggle("is-selected", s === sw);
    }
  });
}

function setFormStatus(msg, error = false) {
  const node = el("form-status");
  node.textContent = msg;
  node.dataset.error = String(error);
}

el("card-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = el("card-name").value.trim();
  if (!name) { setFormStatus("请输入名称", true); return; }

  const uidRes = normalizeUidInput(el("input-uid").value);
  if (!uidRes.ok) { setFormStatus(uidRes.error, true); return; }
  const uid = uidRes.uid;

  let ndefBase64 = "";
  let kind = currentKind;
  let summary = "";
  let payloadText = "";
  let wifiPass = "";

  if (scannedData?.hasNdef) {
    ndefBase64 = scannedData.ndefBase64;
    kind = scannedData.kind || "raw";
    summary = scannedData.summary || "已克隆 NDEF 数据";
    payloadText = scannedData.payloadText || "";
    // If user edited the auto-filled URL or text field after scanning, re-encode it
    if (kind === "url") {
      const editedUrl = el("input-url").value.trim();
      if (editedUrl && editedUrl !== payloadText) {
        ndefBase64 = bridge?.encodeNdef("url", editedUrl, "") || ndefBase64;
        summary = editedUrl;
        payloadText = editedUrl;
      }
    } else if (kind === "text") {
      const editedText = el("input-text").value.trim();
      if (editedText && editedText !== payloadText) {
        ndefBase64 = bridge?.encodeNdef("text", editedText, "") || ndefBase64;
        summary = editedText;
        payloadText = editedText;
      }
    }
  } else if (currentKind === "url") {
    const url = el("input-url").value.trim();
    if (!url) { setFormStatus("请输入链接地址", true); return; }
    ndefBase64 = bridge?.encodeNdef("url", url, "") || "";
    summary = url;
    payloadText = url;
  } else if (currentKind === "text") {
    const text = el("input-text").value.trim();
    if (!text) { setFormStatus("请输入文本内容", true); return; }
    ndefBase64 = bridge?.encodeNdef("text", text, "") || "";
    summary = text;
    payloadText = text;
  } else if (currentKind === "wifi") {
    const ssid = el("input-ssid").value.trim();
    const pass = el("input-pass").value;
    if (!ssid) { setFormStatus("请输入 Wi-Fi 名称", true); return; }
    ndefBase64 = bridge?.encodeNdef("wifi", ssid, pass) || "";
    summary = `Wi-Fi · ${ssid}`;
    payloadText = ssid;
    wifiPass = pass;
  } else {
    if (!uid) { setFormStatus("纯 UID 模式请先扫卡或输入卡号", true); return; }
    summary = `静态卡号 · ${uid}`;
  }

  const card = {
    id: "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name,
    kind,
    summary,
    payloadText,
    wifiPass,
    ndefBase64,
    uid,
    sak: scannedData?.sak || "",
    techs: scannedData?.techs || (ndefBase64 ? "Type 4 NDEF" : "NfcA"),
    theme: selectedSwatch,
    createdAt: Date.now(),
  };

  cards.unshift(card);
  saveCards();
  renderWallet();

  el("card-name").value = "";
  el("input-url").value = "";
  el("input-text").value = "";
  el("input-ssid").value = "";
  el("input-pass").value = "";
  el("input-uid").value = "";
  scannedData = null;
  el("scan-preview").hidden = true;
  setFormStatus("", false);
  selectTab("cards");
});

// ---------------------------------------------------------------------------
// 7. Edit Existing Card Bottom Sheet (Long-Press)
// ---------------------------------------------------------------------------
function setEditStatus(msg, error = false) {
  const node = el("edit-status");
  node.textContent = msg;
  node.dataset.error = String(error);
}

function setEditSwatch(theme) {
  editSwatch = theme || "obsidian";
  for (const s of document.querySelectorAll("#edit-swatches .swatch")) {
    s.classList.toggle("is-selected", s.dataset.themeCard === editSwatch);
  }
}

for (const sw of document.querySelectorAll("#edit-swatches .swatch")) {
  sw.addEventListener("click", () => setEditSwatch(sw.dataset.themeCard));
}

function openEditSheet(cardId) {
  const card = cards.find((c) => c.id === cardId);
  if (!card) return;
  editingCardId = cardId;
  setEditStatus("", false);

  el("edit-kind-badge").textContent = kindLabel(card.kind);
  el("edit-name").value = card.name || "";
  el("edit-uid").value = card.uid || "";
  setEditSwatch(card.theme || "obsidian");

  el("edit-group-url").hidden = card.kind !== "url";
  el("edit-group-text").hidden = card.kind !== "text";
  el("edit-group-wifi").hidden = card.kind !== "wifi";
  el("edit-group-raw").hidden = card.kind !== "raw";

  if (card.kind === "url") {
    el("edit-url").value = card.payloadText || card.summary || "";
  } else if (card.kind === "text") {
    el("edit-text").value = card.payloadText || card.summary || "";
  } else if (card.kind === "wifi") {
    el("edit-ssid").value = card.payloadText || (card.summary || "").replace(/^Wi-Fi\s*·\s*/, "");
    el("edit-pass").value = card.wifiPass || "";
  } else if (card.kind === "raw") {
    el("edit-raw-summary").textContent = card.summary || "已保存的原始 NDEF 字节数据";
  }

  const uidBtn = el("edit-sim-uid");
  if (card.uid) {
    uidBtn.hidden = false;
    uidBtn.textContent = card.id === hwState.activeRootCardId
      ? "当前 UID 已生效（点此还原）"
      : `Root 模拟卡号 ${card.uid}`;
  } else {
    uidBtn.hidden = true;
  }

  el("edit-backdrop").hidden = false;
  el("edit-sheet").hidden = false;
}

function closeEditSheet() {
  editingCardId = null;
  el("edit-backdrop").hidden = true;
  el("edit-sheet").hidden = true;
}

el("edit-backdrop").addEventListener("click", closeEditSheet);
el("edit-close").addEventListener("click", closeEditSheet);

el("edit-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const card = cards.find((c) => c.id === editingCardId);
  if (!card) return;

  const newName = el("edit-name").value.trim();
  if (!newName) { setEditStatus("请输入卡片名称", true); return; }

  const uidRes = normalizeUidInput(el("edit-uid").value);
  if (!uidRes.ok) { setEditStatus(uidRes.error, true); return; }

  let newNdef = card.ndefBase64 || "";
  let newSummary = card.summary || "";
  let newPayload = card.payloadText || "";
  let newWifiPass = card.wifiPass || "";

  if (card.kind === "url") {
    const url = el("edit-url").value.trim();
    if (!url) { setEditStatus("链接不能为空", true); return; }
    if (url !== (card.payloadText || card.summary)) {
      newNdef = bridge?.encodeNdef("url", url, "") || newNdef;
    }
    newSummary = url;
    newPayload = url;
  } else if (card.kind === "text") {
    const text = el("edit-text").value.trim();
    if (!text) { setEditStatus("文本不能为空", true); return; }
    if (text !== (card.payloadText || card.summary)) {
      newNdef = bridge?.encodeNdef("text", text, "") || newNdef;
    }
    newSummary = text;
    newPayload = text;
  } else if (card.kind === "wifi") {
    const ssid = el("edit-ssid").value.trim();
    const pass = el("edit-pass").value;
    if (!ssid) { setEditStatus("Wi-Fi 名称不能为空", true); return; }
    newNdef = bridge?.encodeNdef("wifi", ssid, pass) || newNdef;
    newSummary = `Wi-Fi · ${ssid}`;
    newPayload = ssid;
    newWifiPass = pass;
  } else if (card.kind === "uid") {
    if (!uidRes.uid) { setEditStatus("纯 UID 卡需要保留卡号", true); return; }
    newSummary = `静态卡号 · ${uidRes.uid}`;
  }

  card.name = newName;
  card.uid = uidRes.uid;
  card.theme = editSwatch;
  card.ndefBase64 = newNdef;
  card.summary = newSummary;
  card.payloadText = newPayload;
  card.wifiPass = newWifiPass;

  saveCards();
  // If this card is currently active in HCE, refresh live HCE payload immediately
  if (card.id === hwState.activeHceId && card.ndefBase64) {
    bridge?.activateHceCard(card.id, card.ndefBase64);
  }
  renderWallet();
  closeEditSheet();
});

el("edit-sim-uid").addEventListener("click", () => {
  const card = cards.find((c) => c.id === editingCardId);
  if (!card || !card.uid) return;
  if (card.id === hwState.activeRootCardId) {
    setRootStatus("正在还原系统默认 UID…", false);
    bridge?.restoreRootUidAsync();
  } else {
    setRootStatus(`正在写入静态 UID ${card.uid}…`, false);
    bridge?.applyRootUidAsync(card.id, card.uid, card.sak || "");
  }
  closeEditSheet();
});

el("edit-copy").addEventListener("click", () => {
  const card = cards.find((c) => c.id === editingCardId);
  if (!card) return;
  const text = [card.name, card.summary, card.uid ? `UID: ${card.uid}` : ""].filter(Boolean).join(" | ");
  bridge?.copyText(text);
  closeEditSheet();
});

el("edit-delete").addEventListener("click", () => {
  if (!editingCardId) return;
  if (editingCardId === hwState.activeHceId) {
    hwState.lastApduStatus = "";
    bridge?.stopHceEmulation();
  }
  cards = cards.filter((c) => c.id !== editingCardId);
  saveCards();
  renderWallet();
  closeEditSheet();
});

// ---------------------------------------------------------------------------
// 8. Topbar Root Sheet (Sole Entry for Root Detection & UID Engine)
// ---------------------------------------------------------------------------
function setRootSheetOpen(open) {
  el("root-backdrop").hidden = !open;
  el("root-sheet").hidden = !open;
  el("root-pill").setAttribute("aria-expanded", String(open));
  if (open) bridge?.probeRootAsync();
}

el("root-pill").addEventListener("click", () => {
  setRootSheetOpen(el("root-sheet").hidden);
});
el("root-backdrop").addEventListener("click", () => setRootSheetOpen(false));
el("root-close").addEventListener("click", () => setRootSheetOpen(false));

function setRootStatus(msg, error = false) {
  const node = el("root-status");
  node.textContent = msg;
  node.dataset.error = String(error);
}

el("root-refresh").addEventListener("click", () => {
  el("root-state").textContent = "检测中…";
  bridge?.probeRootAsync();
});

el("conf-select").addEventListener("change", (e) => {
  bridge?.setPreferredConfigPath(e.target.value);
});

el("sync-sak").addEventListener("change", (e) => {
  bridge?.setSyncSak(e.target.checked);
});

el("restore-uid").addEventListener("click", () => {
  setRootStatus("正在卸载临时覆盖并重启 NFC…", false);
  bridge?.restoreRootUidAsync();
});

el("open-nfc-settings").addEventListener("click", () => bridge?.openNfcSettings());

// ---------------------------------------------------------------------------
// 9. Native Hardware Callbacks
// ---------------------------------------------------------------------------
window.__vaultEvents = {
  onHardwareStatus(state) {
    hwState = { ...hwState, ...state };
    const nfcOn = Boolean(hwState.nfcSupported && hwState.nfcEnabled);
    el("nfc-dot").dataset.on = String(nfcOn);
    el("nfc-label").textContent = !hwState.nfcSupported ? "无 NFC" : (nfcOn ? "NFC 就绪" : "NFC 关闭");
    el("nfc-off-banner").hidden = nfcOn;
    if (hwState.deviceModel) el("dev-model").textContent = hwState.deviceModel;
    el("root-active-uid").textContent = hwState.activeRootUid || "系统默认";
    updateScanUi();
    renderWallet();
  },

  onTagScanned(info) {
    // Deliberately DO NOT turn off scanMode here! Keeping ReaderMode active while
    // the sticker is still near the phone prevents Android from dispatching it to Alipay.
    scannedData = info;
    el("scan-preview").hidden = false;
    el("scan-uid").textContent = info.uid || "未读取";
    el("scan-tech").textContent = [info.techs, info.sak ? `SAK ${info.sak}` : ""].filter(Boolean).join(" · ") || "—";
    el("scan-content").textContent = info.hasNdef ? info.summary : "无 NDEF 内容（纯 UID / 加密卡）";

    if (info.uid) el("input-uid").value = info.uid;
    if (info.hasNdef) {
      if (info.kind === "url") { setKind("url"); el("input-url").value = info.payloadText || ""; }
      else if (info.kind === "text") { setKind("text"); el("input-text").value = info.payloadText || ""; }
      else if (info.kind === "wifi") { setKind("wifi"); el("input-ssid").value = info.payloadText || ""; }
    } else {
      setKind("uid");
    }

    if (!el("card-name").value.trim()) {
      el("card-name").value = info.hasNdef
        ? (info.kind === "wifi" ? (info.payloadText || "Wi-Fi 贴纸") : "NFC 贴纸")
        : `门禁卡 ${info.uid ? info.uid.slice(-5) : ""}`.trim();
    }
    setFormStatus("已静默读取贴纸，核对名称后点击「保存到卡包」", false);
  },

  onApduStatus(info) {
    if (info?.message) {
      hwState.lastApduStatus = info.message;
      renderWallet();
    }
  },

  onEmulationTapped() {
    const badge = el("stage-tap-badge");
    badge.hidden = false;
    clearTimeout(window.__tapTimer);
    window.__tapTimer = setTimeout(() => { badge.hidden = true; }, 2600);
  },

  onRootProbe(info) {
    const ok = Boolean(info.hasRoot);
    el("root-dot").dataset.on = String(ok);
    el("root-state").textContent = ok ? "已授权 (uid=0)" : "未授权";
    el("root-active-uid").textContent = info.activeRootUid || "系统默认";
    el("sync-sak").checked = Boolean(info.syncSak);
    el("root-log").textContent = info.log || "—";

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
        opt.textContent = `${item.path}${item.hasNxpCore ? " ★" : ""}`;
        if (item.path === info.selectedPath) opt.selected = true;
        select.append(opt);
      }
    }
  },

  onRootAction(res) {
    setRootStatus(res.message || "", !res.ok);
    if (res.log) el("root-log").textContent = res.log;
    bridge?.probeRootAsync();
  },
};

loadCards();
renderWallet();
bridge?.probeRootAsync();
