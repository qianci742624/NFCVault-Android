const bridge = window.NFCVault;
const THEME_KEY = "nfcvault-theme";
const rootEl = document.documentElement;
const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");

const el = (id) => document.getElementById(id);

let cards = [];
let currentFilter = "all";
let currentKind = "url";
let selectedSwatch = "obsidian";
let scannedData = null;
let detailCardId = null;
let hwState = {
  nfcSupported: true,
  nfcEnabled: true,
  scanMode: false,
  activeHceId: "",
  activeRootCardId: "",
  activeRootUid: "",
  deviceModel: "",
};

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

const dockButtons = [...document.querySelectorAll(".dock-btn")];
const splitButtons = [...document.querySelectorAll(".seg-btn")];
const tabPanels = [...document.querySelectorAll(".tab-panel")];
const secondaryPanels = [...document.querySelectorAll(".secondary-grid > .tab-panel")];

function selectSplitTab(name) {
  const target = name === "root" ? "root" : "add";
  for (const btn of splitButtons) {
    const active = btn.dataset.splitTab === target;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", String(active));
  }
  for (const p of secondaryPanels) {
    p.classList.toggle("is-split-active", p.dataset.panel === target);
  }
  if (target !== "add" && hwState.scanMode) {
    bridge?.setScanMode(false);
  }
}

function selectTab(name) {
  for (const btn of dockButtons) {
    const active = btn.dataset.tab === name;
    btn.classList.toggle("is-active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  }
  for (const p of tabPanels) {
    p.classList.toggle("is-active", p.dataset.panel === name);
  }
  if (name === "add" || name === "root") selectSplitTab(name);
  if (name !== "add" && hwState.scanMode) {
    bridge?.setScanMode(false);
  }
  window.scrollTo({ top: 0, behavior: "instant" });
}

for (const btn of dockButtons) {
  btn.addEventListener("click", () => selectTab(btn.dataset.tab));
}
for (const btn of splitButtons) {
  btn.addEventListener("click", () => selectSplitTab(btn.dataset.splitTab));
}
el("root-pill").addEventListener("click", () => selectTab("root"));
el("empty-go-scan").addEventListener("click", () => {
  selectTab("add");
  bridge?.setScanMode(true);
});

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
    case "raw": return "NDEF 贴纸";
    default: return "UID 卡";
  }
}

function renderStage() {
  const hceCard = cards.find((c) => c.id === hwState.activeHceId);
  const rootCard = cards.find((c) => c.id === hwState.activeRootCardId);
  const activeCard = hceCard || rootCard;

  const stage = el("active-stage");
  if (!activeCard && !hwState.activeRootUid) {
    stage.hidden = true;
    return;
  }

  stage.hidden = false;
  const both = Boolean(hceCard && rootCard && hceCard.id === rootCard.id);
  if (both) {
    el("stage-mode-label").textContent = "HCE + Root UID 双模模拟中";
  } else if (hceCard) {
    el("stage-mode-label").textContent = "HCE 内容模拟中";
  } else {
    el("stage-mode-label").textContent = "Root 静态 UID 已生效";
  }

  el("stage-title").textContent = activeCard ? activeCard.name : "自定义 UID";
  el("stage-sub").textContent = activeCard
    ? (activeCard.summary || activeCard.uid || "—")
    : hwState.activeRootUid;
  el("stage-hint").textContent = hceCard
    ? (hwState.lastApduStatus || (hwState.listenOnly ? "纯被读模式已启用 · 贴近另一部手机即可" : "将手机背面贴近另一部手机或读卡器"))
    : "当前已底层锁定 UID：" + hwState.activeRootUid;
}

function updateFilterCounts() {
  const allN = cards.length;
  const ndefN = cards.filter((c) => Boolean(c.ndefBase64)).length;
  const uidN = cards.filter((c) => Boolean(c.uid)).length;
  const map = { all: `全部 ${allN}`, ndef: `内容 ${ndefN}`, uid: `UID ${uidN}` };
  for (const b of document.querySelectorAll(".filter-btn")) {
    const key = b.dataset.filter;
    if (map[key]) b.textContent = map[key];
  }
}

function renderCards() {
  el("card-count").textContent = `${cards.length} 张贴纸`;
  updateFilterCounts();
  const list = el("card-list");
  list.replaceChildren();

  const filtered = cards.filter((c) => {
    if (currentFilter === "ndef") return Boolean(c.ndefBase64);
    if (currentFilter === "uid") return Boolean(c.uid);
    return true;
  });

  el("empty-state").hidden = filtered.length > 0;

  for (const card of filtered) {
    const isHce = card.id === hwState.activeHceId;
    const isRoot = card.id === hwState.activeRootCardId;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "nfc-card";
    btn.dataset.cardTheme = card.theme || "obsidian";

    const top = document.createElement("div");
    top.className = "nfc-card-top";
    const pill = document.createElement("span");
    pill.className = "card-kind-pill";
    pill.textContent = kindLabel(card.kind);
    top.append(pill);

    if (isHce || isRoot) {
      const badge = document.createElement("span");
      badge.className = "card-active-tag";
      badge.textContent = isHce && isRoot ? "双模" : (isHce ? "HCE" : "UID");
      top.append(badge);
    }

    const title = document.createElement("div");
    title.className = "nfc-card-name";
    title.textContent = card.name;

    const foot = document.createElement("div");
    foot.className = "nfc-card-foot";
    const sum = document.createElement("span");
    sum.className = "nfc-card-summary";
    sum.textContent = card.summary || (card.uid ? "静态卡号贴纸" : "—");
    foot.append(sum);
    if (card.uid) {
      const uidSpan = document.createElement("span");
      uidSpan.className = "nfc-card-uid";
      uidSpan.textContent = card.uid;
      foot.append(uidSpan);
    }

    btn.append(top, title, foot);
    btn.addEventListener("click", () => openDetailSheet(card.id));
    list.append(btn);
  }

  renderStage();
}

for (const fBtn of document.querySelectorAll(".filter-btn")) {
  fBtn.addEventListener("click", () => {
    currentFilter = fBtn.dataset.filter;
    for (const b of document.querySelectorAll(".filter-btn")) {
      b.classList.toggle("is-active", b === fBtn);
    }
    renderCards();
  });
}

el("stage-stop").addEventListener("click", () => {
  if (hwState.activeHceId) hwState.lastApduStatus = ""; bridge?.stopHceEmulation();
  if (hwState.activeRootUid) {
    setRootStatus("正在还原系统默认 UID…", false);
    bridge?.restoreRootUidAsync();
  }
});

function updateScanUi() {
  const on = Boolean(hwState.scanMode);
  const toggleBtn = el("scan-toggle");
  const radar = el("radar-box");
  toggleBtn.textContent = on ? "停止扫卡" : "开始扫卡";
  toggleBtn.classList.toggle("is-scanning", on);
  radar.classList.toggle("is-scanning", on);
  el("radar-title").textContent = on ? "感应中 · 请贴近贴纸" : "等待贴近 NFC 贴纸";
  el("radar-sub").textContent = on
    ? "将实体 NFC 贴纸贴在手机背面顶部感应区，读取后自动填入下方"
    : "点右上角「开始扫卡」，支持自动读取网址、文本、Wi-Fi 及卡号 UID";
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

for (const sw of document.querySelectorAll(".swatch")) {
  sw.addEventListener("click", () => {
    selectedSwatch = sw.dataset.themeCard;
    for (const s of document.querySelectorAll(".swatch")) {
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
  if (!name) {
    setFormStatus("请输入贴纸名称", true);
    return;
  }

  let uid = el("input-uid").value.trim().toUpperCase();
  if (uid) {
    const clean = uid.replace(/[^0-9A-F]/g, "");
    if (![8, 14, 20].includes(clean.length)) {
      setFormStatus("UID 须为 4 字节（8 位）或 7 字节（14 位）十六进制", true);
      return;
    }
    uid = clean.match(/.{2}/g).join(":");
  }

  let ndefBase64 = "";
  let kind = currentKind;
  let summary = "";

  if (scannedData?.hasNdef) {
    ndefBase64 = scannedData.ndefBase64;
    kind = scannedData.kind || "raw";
    summary = scannedData.summary || "已克隆 NDEF 数据";
  } else if (currentKind === "url") {
    const url = el("input-url").value.trim();
    if (!url) { setFormStatus("请输入链接地址", true); return; }
    ndefBase64 = bridge?.encodeNdef("url", url, "") || "";
    summary = url;
  } else if (currentKind === "text") {
    const text = el("input-text").value.trim();
    if (!text) { setFormStatus("请输入文本内容", true); return; }
    ndefBase64 = bridge?.encodeNdef("text", text, "") || "";
    summary = text;
  } else if (currentKind === "wifi") {
    const ssid = el("input-ssid").value.trim();
    const pass = el("input-pass").value;
    if (!ssid) { setFormStatus("请输入 Wi-Fi 名称", true); return; }
    ndefBase64 = bridge?.encodeNdef("wifi", ssid, pass) || "";
    summary = `Wi-Fi · ${ssid}`;
  } else {
    if (!uid) { setFormStatus("纯 UID 模式请先扫卡或输入卡号", true); return; }
    summary = `静态卡号 · ${uid}`;
  }

  const card = {
    id: "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name,
    kind,
    summary,
    ndefBase64,
    uid,
    sak: scannedData?.sak || "",
    techs: scannedData?.techs || (ndefBase64 ? "Type 4 NDEF" : "NfcA"),
    theme: selectedSwatch,
    createdAt: Date.now(),
  };

  cards.unshift(card);
  saveCards();
  renderCards();

  el("card-name").value = "";
  el("input-url").value = "";
  el("input-text").value = "";
  el("input-ssid").value = "";
  el("input-pass").value = "";
  el("input-uid").value = "";
  scannedData = null;
  el("scan-preview").hidden = true;
  if (hwState.scanMode) bridge?.setScanMode(false);
  setFormStatus("已保存到卡包", false);
  selectTab("cards");
});

function openDetailSheet(cardId) {
  const card = cards.find((c) => c.id === cardId);
  if (!card) return;
  detailCardId = cardId;

  el("detail-badge").textContent = kindLabel(card.kind);
  el("detail-name").textContent = card.name;
  el("detail-summary").textContent = card.summary || "—";
  el("detail-uid").textContent = card.uid || "无";
  el("detail-tech").textContent = [card.techs, card.sak ? `SAK ${card.sak}` : ""].filter(Boolean).join(" · ") || "—";

  const hceBtn = el("btn-sim-hce");
  hceBtn.disabled = !card.ndefBase64;
  hceBtn.textContent = card.id === hwState.activeHceId
    ? "停止内容模拟（HCE）"
    : (card.ndefBase64 ? "模拟内容（HCE · 免 Root）" : "无 NDEF 内容（仅 UID 卡）");

  const uidBtn = el("btn-sim-uid");
  uidBtn.disabled = !card.uid;
  uidBtn.textContent = card.id === hwState.activeRootCardId
    ? "当前 UID 已生效（点击还原）"
    : (card.uid ? `模拟卡号 ${card.uid}（Root）` : "未记录 UID");

  el("detail-backdrop").hidden = false;
  el("detail-sheet").hidden = false;
}

function closeDetailSheet() {
  detailCardId = null;
  el("detail-backdrop").hidden = true;
  el("detail-sheet").hidden = true;
}

el("detail-backdrop").addEventListener("click", closeDetailSheet);
el("detail-close").addEventListener("click", closeDetailSheet);

el("btn-sim-hce").addEventListener("click", () => {
  const card = cards.find((c) => c.id === detailCardId);
  if (!card) return;
  if (card.id === hwState.activeHceId) {
    hwState.lastApduStatus = ""; bridge?.stopHceEmulation();
  } else {
    hwState.lastApduStatus = ""; bridge?.activateHceCard(card.id, card.ndefBase64);
  }
  closeDetailSheet();
});

el("btn-sim-uid").addEventListener("click", () => {
  const card = cards.find((c) => c.id === detailCardId);
  if (!card || !card.uid) return;
  if (card.id === hwState.activeRootCardId) {
    setRootStatus("正在还原系统默认 UID…", false);
    bridge?.restoreRootUidAsync();
  } else {
    setRootStatus(`正在通过 Root 写入 UID ${card.uid} 并重启 NFC…`, false);
    bridge?.applyRootUidAsync(card.id, card.uid, card.sak || "");
  }
  closeDetailSheet();
});

el("btn-copy-uid").addEventListener("click", () => {
  const card = cards.find((c) => c.id === detailCardId);
  if (!card) return;
  const text = [card.name, card.summary, card.uid ? `UID: ${card.uid}` : ""].filter(Boolean).join(" | ");
  bridge?.copyText(text);
  closeDetailSheet();
});

el("btn-delete-card").addEventListener("click", () => {
  if (!detailCardId) return;
  if (detailCardId === hwState.activeHceId) hwState.lastApduStatus = ""; bridge?.stopHceEmulation();
  cards = cards.filter((c) => c.id !== detailCardId);
  saveCards();
  renderCards();
  closeDetailSheet();
});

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
    renderCards();
  },

  onTagScanned(info) {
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
    setFormStatus("已读取贴纸数据，确认名称后点击「保存到卡包」", false);
    bridge?.setScanMode(false);
  },

  onApduStatus(info) {
    if (info?.message) {
      hwState.lastApduStatus = info.message;
      renderStage();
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
renderCards();
bridge?.probeRootAsync();
