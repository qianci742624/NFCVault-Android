const bridge = window.NFCVault;
const THEME_KEY = "nfcvault-theme";
const rootEl = document.documentElement;
const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");
const landscapeMedia = window.matchMedia("(min-width: 720px), (orientation: landscape) and (min-width: 560px)");

const el = (id) => document.getElementById(id);

let cards = [];
let currentTab = "cards";      // cards | read | write
let splitTab = "read";         // read | write (landscape right pane)
let currentKind = "url";
let selectedSwatch = "copper";
let editSwatch = "copper";
let createBgFile = "";
let editBgFile = "";
let editTempBgFiles = [];
let scannedData = null;
let editingCardId = null;
const emuState = {
  mode: "idle",        // "idle" | "inline" | "fullscreen"
  activeCardId: "",    // currently emulating card ID
  inlineCardId: "",    // card explicitly activated via top-right quick toggle
  focusCardId: "",     // card currently open in fullscreen stage
  closingCardId: "",   // card currently flying back to stack
  activeAnim: null,    // active Web Animations API Animation on #focus-card
};
let hasInitialHwSync = false;
let hasProbedRoot = false;
let rootProbeDeferredTimer = null;
let editSheetOpen = false;
let settingsSheetOpen = false;
let disclaimerOpen = false;
let disclaimerMandatory = false;
let flipGen = 0;

const DISCLAIMER_VERSION = "v1";
const DISCLAIMER_KEY = "nfcvault-disclaimer-version";
const GITHUB_REPO_URL = "https://github.com/qianci742624/NFCVault-Android";

const SETTINGS_KEY = "nfcvault-settings-v1";
let userSettings = {
  density: "normal",
  defaultHide: false,
  autoRead: false,
  autoWrite: false,
  keepAwake: true,
  haptic: true,
  bgEmulation: false,
};

// Physical Write State
let selectedWriteSourceId = ""; // "__scanned__" | "__wipe__" | card.id
let writeSessionCount = 0;

let hwState = {
  nfcSupported: true,
  nfcEnabled: true,
  nfcMode: "idle",
  scanMode: false,
  writeMode: false,
  writeLabel: "",
  listenOnly: false,
  lastApduStatus: "",
  activeHceId: "",
  activeRootCardId: "",
  activeRootUid: "",
  deviceModel: "",
};

// Block accidental text selection outside inputs
document.addEventListener("selectstart", (e) => {
  const tag = e.target?.tagName;
  if (tag !== "INPUT" && tag !== "TEXTAREA") e.preventDefault();
});
document.addEventListener("contextmenu", (e) => {
  const tag = e.target?.tagName;
  if (tag !== "INPUT" && tag !== "TEXTAREA") e.preventDefault();
});

// ---------------------------------------------------------------------------
// 1. Native Android Back Stack Sync
// ---------------------------------------------------------------------------
function syncSheetDepthClass() {
  document.body.classList.toggle("has-sheet-open", editSheetOpen || settingsSheetOpen);
}

function syncBackInterceptor() {
  const inSubTab = !landscapeMedia.matches && currentTab !== "cards";
  const shouldIntercept = disclaimerOpen || editSheetOpen || settingsSheetOpen || Boolean(emuState.focusCardId) || inSubTab;
  try {
    bridge?.setBackInterceptEnabled?.(shouldIntercept);
  } catch {}
}

function handleNativeBack() {
  if (disclaimerOpen) {
    if (!disclaimerMandatory) closeDisclaimerModal();
    return;
  }
  if (editSheetOpen) {
    closeEditSheet(false);
    return;
  }
  if (settingsSheetOpen) {
    setSettingsSheetOpen(false);
    return;
  }
  if (emuState.focusCardId) {
    stopAllEmulationAndCloseFocus();
    return;
  }
  if (!landscapeMedia.matches && currentTab !== "cards") {
    selectTab("cards");
    return;
  }
  syncBackInterceptor();
}

// ---------------------------------------------------------------------------
// 2. Theme & Safe Insets
// ---------------------------------------------------------------------------
const themeButtons = [...document.querySelectorAll(".theme-btn")];

function applyTheme(mode, persist = true) {
  const valid = mode === "light" || mode === "dark" ? mode : "auto";
  rootEl.setAttribute("data-theme", valid);
  for (const btn of themeButtons) {
    btn.setAttribute("aria-pressed", String(btn.dataset.themeValue === valid));
  }
  const labelNode = el("theme-current-label");
  if (labelNode) {
    labelNode.textContent = valid === "light" ? "浅色" : (valid === "dark" ? "深色" : "跟随系统");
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
  btn.addEventListener("click", () => { applyTheme(btn.dataset.themeValue); try { bridge?.triggerHaptic?.(false); } catch {} });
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

function showToast(msg, error = false) {
  if (!msg) return;
  const node = el("app-toast");
  node.textContent = msg;
  node.dataset.error = String(Boolean(error));
  node.classList.add("is-visible");
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => {
    node.classList.remove("is-visible");
  }, 2400);
}

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) userSettings = { ...userSettings, ...JSON.parse(raw) };
  } catch {}
}

function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(userSettings)); } catch {}
}

const densityButtons = [...document.querySelectorAll(".density-btn")];

function applySettings() {
  const validDensity = ["compact", "normal", "relaxed"].includes(userSettings.density)
    ? userSettings.density : "normal";
  rootEl.setAttribute("data-density", validDensity);
  for (const btn of densityButtons) {
    btn.setAttribute("aria-pressed", String(btn.dataset.density === validDensity));
  }
  if (typeof bridge?.getBackgroundEmulation === "function") {
    try { userSettings.bgEmulation = Boolean(bridge.getBackgroundEmulation()); } catch {}
  }
  el("setting-bg-emulation").checked = Boolean(userSettings.bgEmulation);
  el("setting-default-hide").checked = Boolean(userSettings.defaultHide);
  el("setting-auto-read").checked = Boolean(userSettings.autoRead);
  el("setting-auto-write").checked = Boolean(userSettings.autoWrite);
  el("setting-keep-awake").checked = Boolean(userSettings.keepAwake);
  el("setting-haptic").checked = Boolean(userSettings.haptic);
  try { bridge?.setHapticEnabled?.(Boolean(userSettings.haptic)); } catch {}
  try { bridge?.setKeepScreenOn?.(Boolean(emuState.focusCardId && userSettings.keepAwake)); } catch {}
}

loadSettings();
applySettings();

for (const btn of densityButtons) {
  btn.addEventListener("click", () => {
    userSettings.density = btn.dataset.density;
    saveSettings();
    applySettings();
    try { bridge?.triggerHaptic?.(false); } catch {}
  });
}

el("setting-default-hide").addEventListener("change", (e) => {
  userSettings.defaultHide = e.target.checked;
  el("create-hide-info").checked = userSettings.defaultHide;
  saveSettings();
  updateClearButtonState();
});

el("setting-auto-read").addEventListener("change", (e) => {
  userSettings.autoRead = e.target.checked;
  saveSettings();
});

el("setting-auto-write").addEventListener("change", (e) => {
  userSettings.autoWrite = e.target.checked;
  saveSettings();
});

el("setting-keep-awake").addEventListener("change", (e) => {
  userSettings.keepAwake = e.target.checked;
  saveSettings();
  try { bridge?.setKeepScreenOn?.(Boolean(emuState.focusCardId && userSettings.keepAwake)); } catch {}
});

el("setting-haptic").addEventListener("change", (e) => {
  userSettings.haptic = e.target.checked;
  saveSettings();
  try { bridge?.setHapticEnabled?.(userSettings.haptic); } catch {}
});

el("setting-bg-emulation").addEventListener("change", (e) => {
  userSettings.bgEmulation = e.target.checked;
  saveSettings();
  try { bridge?.setBackgroundEmulation?.(userSettings.bgEmulation); } catch {}
  showToast(userSettings.bgEmulation ? "已开启后台模拟（切出将通过通知栏保活）" : "已关闭后台模拟（切出自动停止）", false);
});

el("setting-open-nfc").addEventListener("click", () => bridge?.openNfcSettings());

el("setting-open-github").addEventListener("click", () => {
  const opened = bridge?.openExternalUrl?.(GITHUB_REPO_URL);
  if (opened === false) {
    bridge?.copyText?.(GITHUB_REPO_URL);
    showToast("已复制 GitHub 仓库地址", false);
  }
});

// Disclaimer Modal Controller (Mandatory on first launch, read-only review in Settings)
function openDisclaimerModal(mandatory) {
  disclaimerMandatory = Boolean(mandatory);
  disclaimerOpen = true;
  el("disclaimer-actions-mandatory").hidden = !disclaimerMandatory;
  el("disclaimer-actions-review").hidden = disclaimerMandatory;
  el("disclaimer-backdrop").classList.add("is-open");
  el("disclaimer-backdrop").setAttribute("aria-hidden", "false");
  el("disclaimer-modal").classList.add("is-open");
  el("disclaimer-modal").setAttribute("aria-hidden", "false");
  syncBackInterceptor();
}

function closeDisclaimerModal() {
  if (disclaimerMandatory) return;
  disclaimerOpen = false;
  el("disclaimer-backdrop").classList.remove("is-open");
  el("disclaimer-backdrop").setAttribute("aria-hidden", "true");
  el("disclaimer-modal").classList.remove("is-open");
  el("disclaimer-modal").setAttribute("aria-hidden", "true");
  syncBackInterceptor();
}

function checkFirstLaunchDisclaimer() {
  let accepted = "";
  try {
    accepted = bridge?.getAcceptedDisclaimerVersion?.() || localStorage.getItem(DISCLAIMER_KEY) || "";
  } catch {}
  if (accepted !== DISCLAIMER_VERSION) {
    openDisclaimerModal(true);
  }
}

el("disclaimer-accept").addEventListener("click", () => {
  try { bridge?.acceptDisclaimer?.(DISCLAIMER_VERSION); } catch {}
  try { localStorage.setItem(DISCLAIMER_KEY, DISCLAIMER_VERSION); } catch {}
  disclaimerMandatory = false;
  closeDisclaimerModal();
  try { bridge?.triggerHaptic?.(false); } catch {}
});

el("disclaimer-decline").addEventListener("click", () => {
  if (bridge?.exitApp) {
    bridge.exitApp();
  } else {
    showToast("不同意免责协议无法使用本应用", true);
  }
});

el("disclaimer-close").addEventListener("click", closeDisclaimerModal);
el("disclaimer-backdrop").addEventListener("click", () => {
  if (!disclaimerMandatory) closeDisclaimerModal();
});
el("setting-open-disclaimer").addEventListener("click", () => openDisclaimerModal(false));

// ---------------------------------------------------------------------------
// 3. 3-Tab Navigation (卡包 / 读取 / 写入) & Landscape Split Switch
// ---------------------------------------------------------------------------
const dockButtons = [...document.querySelectorAll(".dock-btn")];
const splitButtons = [...document.querySelectorAll(".seg-btn")];
const tabPanels = [...document.querySelectorAll(".tab-panel")];
const secondaryPanels = [...document.querySelectorAll(".secondary-grid > .tab-panel")];

function ensureDefaultWriteSource() {
  if (selectedWriteSourceId && resolveWritePayload(selectedWriteSourceId)) return;
  if (scannedData?.hasNdef) {
    selectedWriteSourceId = "__scanned__";
    return;
  }
  const firstWritable = cards.find((c) => Boolean(c.ndefBase64));
  if (firstWritable) {
    selectedWriteSourceId = firstWritable.id;
  }
}

function selectSplitTab(name, armHardware = true, forceArmWrite = false) {
  splitTab = name === "write" ? "write" : "read";
  for (const btn of splitButtons) {
    const active = btn.dataset.splitTab === splitTab;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", String(active));
  }
  for (const p of secondaryPanels) {
    p.classList.toggle("is-split-active", p.dataset.panel === splitTab);
  }
  if (splitTab === "write") {
    const shouldArm = forceArmWrite || (armHardware && userSettings.autoWrite);
    if (shouldArm) ensureDefaultWriteSource();
    renderWriteSources();
    if (shouldArm && selectedWriteSourceId) {
      armSelectedWriteSource();
    } else if (armHardware) {
      bridge?.setScanMode(false);
      bridge?.stopWriteMode();
    }
  } else {
    bridge?.stopWriteMode();
    if (armHardware && userSettings.autoRead && !hwState.activeHceId) {
      bridge?.setScanMode(true);
    } else if (armHardware && !userSettings.autoRead) {
      bridge?.setScanMode(false);
    }
  }
}

const TAB_ORDER = { cards: 0, read: 1, write: 2 };

function selectTab(name, forceArmWrite = false) {
  const prevTab = currentTab;
  const nextTab = ["cards", "read", "write"].includes(name) ? name : "cards";
  const dir = (TAB_ORDER[nextTab] ?? 0) - (TAB_ORDER[prevTab] ?? 0);
  currentTab = nextTab;

  for (const btn of dockButtons) {
    const active = btn.dataset.tab === currentTab;
    btn.classList.toggle("is-active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  }
  for (const p of tabPanels) {
    const active = p.dataset.panel === currentTab;
    p.classList.remove("anim-from-right", "anim-from-left");
    if (active && dir !== 0) {
      p.classList.add(dir > 0 ? "anim-from-right" : "anim-from-left");
    }
    p.classList.toggle("is-active", active);
  }

  if (currentTab === "read") {
    selectSplitTab("read", false);
    bridge?.setScanMode(Boolean(userSettings.autoRead));
  } else if (currentTab === "write") {
    selectSplitTab("write", false);
    const shouldArm = forceArmWrite || Boolean(userSettings.autoWrite);
    if (shouldArm) ensureDefaultWriteSource();
    renderWriteSources();
    if (shouldArm && selectedWriteSourceId) {
      armSelectedWriteSource();
    } else {
      bridge?.setScanMode(false);
      bridge?.stopWriteMode();
    }
  } else {
    // cards tab: turn off read/write modes so HCE emulation works cleanly
    if (!landscapeMedia.matches) {
      bridge?.stopWriteMode();
      bridge?.setScanMode(false);
    }
  }
  updateDockIndicator();
  syncBackInterceptor();
  window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  syncTopbarScrolled();
}

let topbarIsScrolled = false;
function syncTopbarScrolled() {
  const bar = el("topbar");
  if (!bar) return;
  const p1 = document.querySelector(".pane-primary");
  const p2 = document.querySelector(".secondary-grid");
  const scrolled =
    (window.scrollY || document.documentElement.scrollTop || 0) > 8 ||
    Boolean(p1 && p1.scrollTop > 8) ||
    Boolean(p2 && p2.scrollTop > 8);
  if (scrolled !== topbarIsScrolled) {
    topbarIsScrolled = scrolled;
    bar.classList.toggle("is-scrolled", scrolled);
  }
}

window.addEventListener("scroll", syncTopbarScrolled, { passive: true });
document.querySelector(".pane-primary")?.addEventListener("scroll", syncTopbarScrolled, { passive: true });
document.querySelector(".secondary-grid")?.addEventListener("scroll", syncTopbarScrolled, { passive: true });

function updateDockIndicator(instant = false) {
  const indicator = el("dock-indicator");
  const activeBtn = document.querySelector(".dock-btn.is-active");
  if (!indicator || !activeBtn) return;
  const left = activeBtn.offsetLeft;
  const width = activeBtn.offsetWidth;
  if (!width) return;
  if (instant) {
    indicator.style.transition = "none";
  }
  indicator.style.width = width + "px";
  indicator.style.transform = `translate3d(${left}px, 0, 0)`;
  if (instant) {
    indicator.getBoundingClientRect();
    indicator.style.transition = "";
  }
}

window.addEventListener("resize", () => updateDockIndicator(true));

for (const btn of dockButtons) {
  btn.addEventListener("click", () => selectTab(btn.dataset.tab));
}
for (const btn of splitButtons) {
  btn.addEventListener("click", () => selectSplitTab(btn.dataset.splitTab, true));
}
el("empty-go-scan").addEventListener("click", () => selectTab("read"));

// ---------------------------------------------------------------------------
// 4. Persistence & Helpers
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

function bgUrlFor(fileName) {
  return fileName ? `/card-bg/${encodeURIComponent(fileName)}` : "";
}

function base64ByteLength(b64) {
  if (!b64) return 0;
  const clean = b64.replace(/=+$/, "");
  return Math.floor((clean.length * 3) / 4);
}

function kindLabel(kind) {
  switch (kind) {
    case "url": return "URL";
    case "text": return "TEXT";
    case "wifi": return "WI-FI";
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
  svg.setAttribute("stroke-width", "1.9");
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
// 5. Long-Press Stack Gesture & Drag-to-Reorder Engine
// ---------------------------------------------------------------------------

function getScrollContainer() {
  const pane = document.querySelector(".pane-primary");
  if (pane && pane.scrollHeight > pane.clientHeight + 4) return pane;
  return document.scrollingElement || document.documentElement;
}

function bindStackCardGestures(cardEl, cardIndex, card) {
  let holdTimer = null;
  let armed = false;
  let dragging = false;
  let cancelledByScroll = false;
  let startX = 0;
  let startY = 0;
  let startScrollTop = 0;
  let activePointerId = null;

  let stackEl = null;
  let siblingEls = [];
  let stepPx = 68;
  let targetIndex = cardIndex;

  const clearTimer = () => {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
  };

  const beginDrag = (e) => {
    if (cards.length < 2) return;
    dragging = true;
    stackEl = el("wallet-stack");
    siblingEls = [...stackEl.querySelectorAll(".wallet-card")];
    if (siblingEls.length >= 2) {
      const r0 = siblingEls[0].getBoundingClientRect();
      const r1 = siblingEls[1].getBoundingClientRect();
      stepPx = Math.max(44, r1.top - r0.top);
    }
    targetIndex = cardIndex;
    startScrollTop = getScrollContainer().scrollTop;

    cardEl.classList.remove("is-pressing", "is-armed");
    cardEl.classList.add("is-dragging");
    stackEl.classList.add("is-dragging-active");
    try { cardEl.setPointerCapture(e.pointerId); } catch {}
    try { bridge?.triggerHaptic?.(false); } catch {}
  };

  const updateDrag = (e) => {
    const scroller = getScrollContainer();
    const vh = window.innerHeight;
    if (e.clientY < 96) scroller.scrollTop = Math.max(0, scroller.scrollTop - 8);
    else if (e.clientY > vh - 96) scroller.scrollTop = scroller.scrollTop + 8;

    const scrollDelta = scroller.scrollTop - startScrollTop;
    const dy = (e.clientY - startY) + scrollDelta;
    cardEl.style.transform = `translate3d(0, ${dy}px, 0) scale(1.03)`;

    const deltaSlots = Math.round(dy / stepPx);
    const nextIdx = Math.max(0, Math.min(cards.length - 1, cardIndex + deltaSlots));

    if (nextIdx !== targetIndex) {
      targetIndex = nextIdx;
      try { bridge?.triggerHaptic?.(false); } catch {}
      siblingEls.forEach((sib, idx) => {
        if (idx === cardIndex) return;
        if (targetIndex > cardIndex && idx > cardIndex && idx <= targetIndex) {
          sib.style.transform = `translate3d(0, ${-stepPx}px, 0)`;
        } else if (targetIndex < cardIndex && idx >= targetIndex && idx < cardIndex) {
          sib.style.transform = `translate3d(0, ${stepPx}px, 0)`;
        } else {
          sib.style.transform = "";
        }
      });
    }
  };

  const finishDrag = (commit) => {
    if (stackEl) stackEl.classList.remove("is-dragging-active");
    cardEl.classList.remove("is-dragging");
    for (const sib of siblingEls) sib.style.transform = "";
    if (commit && targetIndex !== cardIndex) {
      const [moved] = cards.splice(cardIndex, 1);
      cards.splice(targetIndex, 0, moved);
      saveCards();
    }
    dragging = false;
    armed = false;
    renderWallet();
    renderWriteSources();
  };

  // Prevent Android WebView from hijacking vertical drag into page scroll once armed
  cardEl.addEventListener("touchmove", (e) => {
    if (armed || dragging) {
      e.preventDefault();
    }
  }, { passive: false });

  cardEl.addEventListener("pointerdown", (e) => {
    if (e.button && e.button !== 0) return;
    if (e.target.closest(".quick-emulate-btn")) return;
    activePointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    armed = false;
    dragging = false;
    cancelledByScroll = false;

    cardEl.classList.add("is-pressing");
    holdTimer = setTimeout(() => {
      holdTimer = null;
      armed = true;
      cardEl.classList.remove("is-pressing");
      cardEl.classList.add("is-armed");
      try { cardEl.setPointerCapture(activePointerId); } catch {}
      try { bridge?.triggerHaptic?.(true); } catch {}
    }, 340);
  });

  cardEl.addEventListener("pointermove", (e) => {
    if (e.pointerId !== activePointerId) return;
    const dx = Math.abs(e.clientX - startX);
    const dy = Math.abs(e.clientY - startY);

    if (dragging) { e.preventDefault(); updateDrag(e); return; }
    if (armed) {
      if (dy > 8 && cards.length >= 2) { e.preventDefault(); beginDrag(e); updateDrag(e); }
      return;
    }
    if (dx > 10 || dy > 10) {
      cancelledByScroll = true;
      clearTimer();
      cardEl.classList.remove("is-pressing");
    }
  });

  cardEl.addEventListener("pointerup", (e) => {
    if (e.pointerId !== activePointerId) return;
    activePointerId = null;
    clearTimer();
    cardEl.classList.remove("is-pressing", "is-armed");

    if (dragging) { finishDrag(true); return; }
    if (armed) { armed = false; openEditSheet(card.id); return; }

    if (!cancelledByScroll) {
      if (emuState.focusCardId === card.id) {
        stopAllEmulationAndCloseFocus();
      } else {
        startEmulatingCard(card);
      }
    }
  });

  cardEl.addEventListener("pointercancel", (e) => {
    if (e.pointerId !== activePointerId) return;
    activePointerId = null;
    clearTimer();
    cardEl.classList.remove("is-pressing", "is-armed");
    if (dragging) finishDrag(false);
    armed = false;
  });
}

function bindSimpleGestures(element, onTap, onLongPress) {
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
    if (typeof onLongPress === "function") {
      timer = setTimeout(() => {
        longPressed = true;
        timer = null;
        element.classList.remove("is-pressing");
        try { bridge?.triggerHaptic?.(true); } catch {}
        onLongPress();
      }, 430);
    }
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

// ---------------------------------------------------------------------------
// 6. Unified Emulation State Machine & Interruptible WAAPI FLIP Stage
// ---------------------------------------------------------------------------
let focusOpenedAt = 0;

function snapToDevicePixel(val) {
  const dpr = window.devicePixelRatio || 1;
  return Math.round(val * dpr) / dpr;
}

function cancelActiveFlipAnim() {
  if (emuState.activeAnim) {
    try { emuState.activeAnim.cancel(); } catch {}
    emuState.activeAnim = null;
  }
  const focusCardEl = el("focus-card");
  if (focusCardEl) focusCardEl.style.transformOrigin = "";
}

function findStackCardEl(cardId) {
  if (!cardId) return null;
  return [...document.querySelectorAll("#wallet-stack .wallet-card")].find((n) => n.dataset.cardId === cardId) || null;
}

function clearFlipHiddenCards() {
  for (const n of document.querySelectorAll("#wallet-stack .wallet-card.is-flip-hidden")) {
    n.classList.remove("is-flip-hidden");
  }
}

function applyStackParting(activeCardId) {
  const stackCards = [...document.querySelectorAll("#wallet-stack .wallet-card")];
  const activeIdx = stackCards.findIndex((n) => n.dataset.cardId === activeCardId);
  stackCards.forEach((node, idx) => {
    node.classList.remove("is-stack-parted-below", "is-stack-parted-above");
    if (activeIdx === -1 || idx === activeIdx) return;
    if (idx > activeIdx) node.classList.add("is-stack-parted-below");
    else node.classList.add("is-stack-parted-above");
  });
}

function clearStackParting(mode = "all") {
  for (const n of document.querySelectorAll("#wallet-stack .wallet-card")) {
    if (mode === "above") {
      n.classList.remove("is-stack-parted-above");
    } else if (mode === "below") {
      n.classList.remove("is-stack-parted-below");
    } else {
      n.classList.remove("is-stack-parted-below", "is-stack-parted-above");
    }
  }
}

function hasCardsBelowInStack(cardId) {
  const stackCards = [...document.querySelectorAll("#wallet-stack .wallet-card")];
  const idx = stackCards.findIndex((n) => n.dataset.cardId === cardId);
  return idx !== -1 && idx < stackCards.length - 1;
}

// Measure true unscaled layout rect even while CSS .is-pressing transition is unwinding
function measureUnscaledRect(node) {
  if (!node) return null;
  const prevTrans = node.style.transition;
  const prevTransform = node.style.transform;
  node.classList.remove("is-pressing");
  node.style.transition = "none";
  node.style.transform = "none";
  const rect = node.getBoundingClientRect();
  node.style.transform = prevTransform;
  node.style.transition = prevTrans;
  return rect;
}

// Lock ripple & breathing-dot CSS animations to timeline epoch 0 so mirror & real card match frame-for-frame
function syncRipplePhase(container) {
  if (!container || typeof container.getAnimations !== "function") return;
  try {
    for (const a of container.getAnimations({ subtree: true })) {
      if (a.animationName === "quickWave" || a.animationName === "quickDotBreath") {
        a.startTime = 0;
      }
    }
  } catch {}
}

function stopHardwareEmulation(withHaptic = true) {
  hwState.lastApduStatus = "";
  const prevRootCard = hwState.activeRootCardId;
  hwState.activeHceId = "";
  emuState.activeCardId = "";
  emuState.inlineCardId = "";
  emuState.mode = "idle";
  bridge?.stopHceEmulation();
  if (prevRootCard) {
    const c = cards.find((item) => item.id === prevRootCard);
    if (!c || !c.ndefBase64) {
      hwState.activeRootCardId = "";
      hwState.activeRootUid = "";
      bridge?.restoreRootUidAsync();
    }
  }
  if (withHaptic) {
    try { bridge?.triggerHaptic?.(false); } catch {}
  }
  syncWalletCardStates();
}

function toggleInlineEmulation(card) {
  if (!card) return;
  const isInlineRunning = card.id === emuState.inlineCardId &&
    (card.id === hwState.activeHceId || card.id === hwState.activeRootCardId || card.id === emuState.activeCardId);
  if (isInlineRunning) {
    stopHardwareEmulation(true);
    return;
  }
  hwState.lastApduStatus = "";
  if (card.ndefBase64) {
    emuState.mode = "inline";
    emuState.activeCardId = card.id;
    emuState.inlineCardId = card.id;
    hwState.activeHceId = card.id;
    syncWalletCardStates();
    bridge?.activateHceCard(card.id, card.name || "NFC 贴纸", card.ndefBase64);
  } else if (card.uid) {
    emuState.mode = "inline";
    emuState.activeCardId = card.id;
    emuState.inlineCardId = card.id;
    syncWalletCardStates();
    setRootStatus(`正在通过 Root 模拟 UID ${card.uid}…`, false);
    bridge?.applyRootUidAsync(card.id, card.uid, card.sak || "");
  } else {
    openEditSheet(card.id);
  }
}

function openFocusOverlayWithFlip(cardId, mirrorStartActive) {
  const myGen = ++flipGen;
  const stageEl = el("focus-stage");
  const focusCardEl = el("focus-card");
  const mirrorEl = el("focus-card-quick-mirror");

  // Support seamless mid-flight interruption if closing the same card
  const interruptingSame = Boolean(emuState.closingCardId === cardId && emuState.activeAnim);
  const midAirRect = interruptingSame ? focusCardEl.getBoundingClientRect() : null;
  cancelActiveFlipAnim();

  if (!interruptingSame) {
    clearStackParting();
    clearFlipHiddenCards();
  }

  const sourceEl = findStackCardEl(cardId);
  // Measure unscaled resting source rect so .is-pressing scale(0.988) never creates a start hitch
  const fromRect = midAirRect || (sourceEl ? measureUnscaledRect(sourceEl) : null);

  emuState.mode = "fullscreen";
  emuState.focusCardId = cardId;
  emuState.closingCardId = "";
  focusOpenedAt = Date.now();
  el("focus-beacon").classList.remove("is-tapped");

  renderFocusStage();
  if (mirrorEl) {
    mirrorEl.classList.toggle("is-active", Boolean(mirrorStartActive));
    if (mirrorStartActive) syncRipplePhase(mirrorEl);
  }

  if (sourceEl) sourceEl.classList.add("is-flip-hidden");

  // Mount stage invisibly (backdrop=0, mirror=1) so we can measure exact unscaled resting fullscreen rect
  stageEl.classList.remove("is-closing", "is-open");
  stageEl.classList.add("is-stage-mounted");
  stageEl.setAttribute("aria-hidden", "false");

  const toRect = measureUnscaledRect(focusCardEl);
  if (fromRect && fromRect.width > 40 && toRect && toRect.width > 40 && typeof focusCardEl.animate === "function") {
    const dx = snapToDevicePixel(fromRect.left - toRect.left);
    const dy = snapToDevicePixel(fromRect.top - toRect.top);
    const sameSize = Math.abs(fromRect.width - toRect.width) < 1.25 && Math.abs(fromRect.height - toRect.height) < 1.25;
    const startTransform = sameSize
      ? `translate3d(${dx}px, ${dy}px, 0)`
      : `translate3d(${dx}px, ${dy}px, 0) scale(${fromRect.width / toRect.width}, ${fromRect.height / toRect.height})`;
    const endTransform = sameSize ? "translate3d(0, 0, 0)" : "translate3d(0, 0, 0) scale(1, 1)";

    focusCardEl.style.transformOrigin = "0 0";

    // Pure transform-only WAAPI -> 100% GPU compositor thread at locked 120Hz
    const anim = focusCardEl.animate(
      [
        { transform: startTransform },
        { transform: endTransform },
      ],
      {
        duration: 340,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        fill: "both",
      }
    );
    emuState.activeAnim = anim;

    anim.onfinish = () => {
      if (flipGen !== myGen || emuState.activeAnim !== anim) return;
      emuState.activeAnim = null;
      anim.cancel();
      focusCardEl.style.transformOrigin = "";
    };

    // Trigger backdrop fade, beacon rise, mirror fade-out & stack parting on next frame
    requestAnimationFrame(() => {
      if (flipGen !== myGen) return;
      stageEl.classList.add("is-open");
      applyStackParting(cardId);
    });
  } else {
    stageEl.classList.add("is-open");
    applyStackParting(cardId);
  }

  try { bridge?.setKeepScreenOn?.(Boolean(userSettings.keepAwake)); } catch {}
  syncBackInterceptor();
}

function startEmulatingCard(card) {
  if (!card) return;
  if (!card.ndefBase64 && !card.uid) {
    openEditSheet(card.id);
    return;
  }

  const wasThisCardInline = card.id === emuState.inlineCardId;
  const alreadyRunningThis = card.id === hwState.activeHceId || card.id === hwState.activeRootCardId;

  hwState.lastApduStatus = "";
  // Switching from Card A (inline) -> Card B (fullscreen) clears Card A inline cleanly
  if (emuState.inlineCardId && emuState.inlineCardId !== card.id) {
    emuState.inlineCardId = "";
    syncWalletCardStates();
  }

  emuState.activeCardId = card.id;
  openFocusOverlayWithFlip(card.id, wasThisCardInline);

  if (!alreadyRunningThis) {
    if (card.ndefBase64) {
      hwState.activeHceId = card.id;
      bridge?.activateHceCard(card.id, card.name || "NFC 贴纸", card.ndefBase64);
    } else if (card.uid) {
      setRootStatus(`正在通过 Root 模拟 UID ${card.uid}…`, false);
      bridge?.applyRootUidAsync(card.id, card.uid, card.sak || "");
    }
  }
}

function stopAllEmulationAndCloseFocus(instant = false) {
  const closingId = emuState.focusCardId;
  if (!closingId && !emuState.closingCardId) return;

  const keepInline = Boolean(closingId && closingId === emuState.inlineCardId);
  const myGen = ++flipGen;
  const stageEl = el("focus-stage");
  const focusCardEl = el("focus-card");
  const mirrorEl = el("focus-card-quick-mirror");

  // 1. Capture live on-screen rect BEFORE cancelling WAAPI or pressing state
  const currentRect = focusCardEl.getBoundingClientRect();
  cancelActiveFlipAnim();

  emuState.focusCardId = "";
  el("focus-beacon").classList.remove("is-tapped");
  try { bridge?.setKeepScreenOn?.(false); } catch {}

  const targetEl = !instant ? findStackCardEl(closingId) : null;
  const coveredBelow = Boolean(targetEl && hasCardsBelowInStack(closingId));

  // Cards above are behind the closing card -> glide back immediately.
  // Cards below overlap its lower half -> stay parted until upper card lands at z-index: 1,
  // then glide smoothly OVER it (zero z-index snap or frozen pause!).
  clearStackParting(coveredBelow ? "above" : "all");

  if (targetEl && (stageEl.classList.contains("is-open") || stageEl.classList.contains("is-stage-mounted")) && typeof focusCardEl.animate === "function") {
    // 2. Measure true 100% unscaled rects (immune to .is-pressing scale(0.984) transition!)
    const baseRect = measureUnscaledRect(focusCardEl);
    const toRect = measureUnscaledRect(targetEl);
    const inView = toRect && toRect.bottom > 0 && toRect.top < window.innerHeight && toRect.width > 40;

    if (inView && baseRect && baseRect.width > 40 && currentRect.width > 40) {
      emuState.closingCardId = closingId;
      if (mirrorEl) {
        mirrorEl.classList.toggle("is-active", keepInline);
        if (keepInline) syncRipplePhase(mirrorEl);
      }

      const startSameSize = Math.abs(currentRect.width - baseRect.width) < 1.25 && Math.abs(currentRect.height - baseRect.height) < 1.25;
      const endSameSize = Math.abs(toRect.width - baseRect.width) < 1.25 && Math.abs(toRect.height - baseRect.height) < 1.25;

      const startDx = snapToDevicePixel(currentRect.left - baseRect.left);
      const startDy = snapToDevicePixel(currentRect.top - baseRect.top);
      const endDx = snapToDevicePixel(toRect.left - baseRect.left);
      const endDy = snapToDevicePixel(toRect.top - baseRect.top);

      const startTransform = (startSameSize && endSameSize)
        ? `translate3d(${startDx}px, ${startDy}px, 0)`
        : `translate3d(${startDx}px, ${startDy}px, 0) scale(${currentRect.width / baseRect.width}, ${currentRect.height / baseRect.height})`;
      const endTransform = (startSameSize && endSameSize)
        ? `translate3d(${endDx}px, ${endDy}px, 0)`
        : `translate3d(${endDx}px, ${endDy}px, 0) scale(${endSameSize ? 1 : toRect.width / baseRect.width}, ${endSameSize ? 1 : toRect.height / baseRect.height})`;

      stageEl.classList.remove("is-open");
      stageEl.classList.add("is-closing");
      stageEl.setAttribute("aria-hidden", "true");

      if (keepInline) {
        emuState.mode = "inline";
        try { bridge?.triggerHaptic?.(false); } catch {}
        syncWalletCardStates();
        syncRipplePhase(targetEl);
      } else {
        stopHardwareEmulation(true);
      }
      syncBackInterceptor();

      focusCardEl.style.transformOrigin = "0 0";

      // Pure transform-only WAAPI -> 100% GPU compositor thread; crisp duration avoids sluggish tail
      const closeDuration = coveredBelow ? 235 : 265;
      const anim = focusCardEl.animate(
        [
          { transform: startTransform },
          { transform: endTransform },
        ],
        {
          duration: closeDuration,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
          fill: "both",
        }
      );
      emuState.activeAnim = anim;

      anim.onfinish = () => {
        if (flipGen !== myGen || emuState.activeAnim !== anim) return;
        // Same-frame pixel handoff: reveal landed stack card & hide focus overlay together
        emuState.activeAnim = null;
        emuState.closingCardId = "";
        if (keepInline) syncRipplePhase(targetEl);
        clearFlipHiddenCards();
        stageEl.classList.remove("is-closing", "is-stage-mounted");
        anim.cancel();
        focusCardEl.style.transformOrigin = "";
        if (coveredBelow) {
          // Now that upper card sits cleanly at its real stack z-index, glide lower cards smoothly over it
          requestAnimationFrame(() => {
            if (flipGen !== myGen) return;
            clearStackParting("below");
          });
        }
      };
      return;
    }
  }

  emuState.closingCardId = "";
  clearStackParting();
  stageEl.classList.remove("is-open", "is-closing", "is-stage-mounted");
  stageEl.setAttribute("aria-hidden", "true");
  clearFlipHiddenCards();
  if (keepInline) {
    emuState.mode = "inline";
    try { bridge?.triggerHaptic?.(false); } catch {}
    syncWalletCardStates();
  } else {
    stopHardwareEmulation(true);
  }
  syncBackInterceptor();
}

function renderFocusStage() {
  const card = cards.find((c) => c.id === emuState.focusCardId);
  if (!card) return;

  const focusCardEl = el("focus-card");
  focusCardEl.dataset.cardTheme = card.theme || "copper";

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

  el("focus-card-name").textContent = card.name;
  const hidden = Boolean(card.hideInfo);
  const focusKindEl = el("focus-card-kind");
  focusKindEl.textContent = hidden ? "" : kindLabel(card.kind);
  focusKindEl.hidden = hidden;
  el("focus-card-bottom").hidden = hidden;
  if (!hidden) {
    const fullContent = card.payloadText || card.summary || "";
    const isPureUidDup = card.kind === "uid" && card.uid;
    const sumEl = el("focus-card-summary");
    sumEl.textContent = isPureUidDup ? "" : fullContent;
    sumEl.hidden = !sumEl.textContent;

    const uidText = card.uid ? `UID ${card.uid}` : "";
    const sizeBytes = base64ByteLength(card.ndefBase64);
    const extraText = sizeBytes > 0 ? `${sizeBytes} B` : (card.sak ? `SAK ${card.sak}` : "");
    el("focus-card-uid").textContent = uidText;
    el("focus-card-extra").textContent = extraText;
    el("focus-card-meta-row").hidden = !uidText && !extraText;
  }

  if (hidden) {
    el("focus-caption").textContent = card.name;
  } else if (card.uid) {
    const tail = card.uid.replace(/:/g, "").slice(-4);
    el("focus-caption").textContent = `${card.name}  ••${tail}`;
  } else {
    el("focus-caption").textContent = card.name;
  }
}

bindSimpleGestures(
  el("focus-card"),
  () => stopAllEmulationAndCloseFocus(),
  null
);

let stageBackdropDown = false;
el("focus-stage").addEventListener("pointerdown", (e) => {
  stageBackdropDown = (e.target === el("focus-stage"));
});
el("focus-stage").addEventListener("pointerup", (e) => {
  if (stageBackdropDown && e.target === el("focus-stage") && Date.now() - focusOpenedAt > 240) {
    stopAllEmulationAndCloseFocus();
  }
  stageBackdropDown = false;
});
el("focus-stage").addEventListener("pointercancel", () => {
  stageBackdropDown = false;
});

// ---------------------------------------------------------------------------
// 7. Render Google Wallet Overlapping Card Stack + In-Place State Sync
// ---------------------------------------------------------------------------
function updateQuickButtonVisual(quickBtn, active) {
  const wasActive = quickBtn.classList.contains("is-active");
  if (wasActive === active) return;

  quickBtn.classList.toggle("is-active", active);
  quickBtn.classList.remove("is-tapped");
  quickBtn.setAttribute("aria-label", active ? "停止快捷模拟" : "快捷模拟");
  quickBtn.setAttribute("aria-pressed", String(active));

  const existingWave = quickBtn.querySelector(".nfc-wave-icon");
  quickBtn.replaceChildren();
  if (active) {
    const pulse1 = document.createElement("span");
    pulse1.className = "quick-pulse";
    pulse1.setAttribute("aria-hidden", "true");
    const pulse2 = document.createElement("span");
    pulse2.className = "quick-pulse quick-pulse-2";
    pulse2.setAttribute("aria-hidden", "true");
    const tapRipple = document.createElement("span");
    tapRipple.className = "quick-tap-ripple";
    tapRipple.setAttribute("aria-hidden", "true");
    const dot = document.createElement("span");
    dot.className = "wallet-active-dot";
    quickBtn.append(pulse1, pulse2, tapRipple, dot);
  }
  quickBtn.append(existingWave || createWaveSvg());
  if (active) syncRipplePhase(quickBtn);
}

function isCardInlineActive(cardId) {
  const isHce = cardId === hwState.activeHceId;
  const isRoot = cardId === hwState.activeRootCardId;
  const isHiddenForFlip = cardId === emuState.focusCardId || cardId === emuState.closingCardId;
  return (cardId === emuState.inlineCardId && (isHce || isRoot || cardId === emuState.activeCardId)) ||
    (isRoot && !isHce && !isHiddenForFlip);
}

// Fast in-place state sync: NEVER destroys or recreates card DOM nodes during animations
function syncWalletCardStates() {
  const stackCards = document.querySelectorAll("#wallet-stack .wallet-card");
  for (const item of stackCards) {
    const cardId = item.dataset.cardId || "";
    const isHiddenForFlip = cardId === emuState.focusCardId || cardId === emuState.closingCardId;
    item.classList.toggle("is-flip-hidden", isHiddenForFlip);
    const quickBtn = item.querySelector(".quick-emulate-btn");
    if (quickBtn) {
      updateQuickButtonVisual(quickBtn, isCardInlineActive(cardId));
    }
  }
}

function renderWallet() {
  el("card-count").textContent = `${cards.length} 张`;
  el("empty-state").hidden = cards.length > 0;
  el("wallet-tip").hidden = cards.length === 0;

  const stack = el("wallet-stack");
  stack.replaceChildren();

  cards.forEach((card, idx) => {
    const isHiddenForFlip = card.id === emuState.focusCardId || card.id === emuState.closingCardId;
    const isInlineActive = isCardInlineActive(card.id);
    const hidden = Boolean(card.hideInfo);
    const hasCustomBg = Boolean(card.bgImage);

    const item = document.createElement("div");
    item.className = "wallet-card" + (hasCustomBg ? " has-custom-bg" : "") + (isHiddenForFlip ? " is-flip-hidden" : "");
    item.setAttribute("role", "button");
    item.setAttribute("tabindex", "0");
    item.dataset.cardId = card.id;
    item.dataset.cardTheme = card.theme || "copper";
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
    }

    const grain = document.createElement("div");
    grain.className = "card-grain";
    grain.setAttribute("aria-hidden", "true");
    item.append(grain);

    const top = document.createElement("div");
    top.className = "wallet-card-top";

    const nameEl = document.createElement("div");
    nameEl.className = "wallet-card-name";
    nameEl.textContent = card.name;

    const right = document.createElement("div");
    right.className = "wallet-card-right";

    if (!hidden) {
      const kindSpan = document.createElement("span");
      kindSpan.className = "wallet-card-kind";
      kindSpan.textContent = kindLabel(card.kind);
      right.append(kindSpan);
    }
    const quickBtn = document.createElement("button");
    quickBtn.type = "button";
    quickBtn.className = "quick-emulate-btn";
    quickBtn.setAttribute("aria-label", "快捷模拟");
    quickBtn.setAttribute("aria-pressed", "false");
    quickBtn.append(createWaveSvg());
    if (isInlineActive) updateQuickButtonVisual(quickBtn, true);

    quickBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    quickBtn.addEventListener("pointerup", (e) => e.stopPropagation());
    quickBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleInlineEmulation(card);
    });
    right.append(quickBtn);

    top.append(nameEl, right);
    item.append(top);

    if (!hidden) {
      const bottom = document.createElement("div");
      bottom.className = "wallet-card-bottom";

      const fullContent = card.payloadText || card.summary || "";
      const isPureUidDup = card.kind === "uid" && card.uid;
      if (fullContent && !isPureUidDup) {
        const sum = document.createElement("div");
        sum.className = "wallet-card-summary";
        sum.textContent = fullContent;
        bottom.append(sum);
      }

      const uidText = card.uid ? `UID ${card.uid}` : "";
      const sizeBytes = base64ByteLength(card.ndefBase64);
      const extraText = sizeBytes > 0 ? `${sizeBytes} B` : (card.sak ? `SAK ${card.sak}` : "");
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

    bindStackCardGestures(item, idx, card);
    stack.append(item);
  });

  if (emuState.focusCardId) renderFocusStage();
}

// ---------------------------------------------------------------------------
// 8. Physical NFC Tag Writer Controller (写入功能)
// ---------------------------------------------------------------------------
function resolveWritePayload(sourceId) {
  if (sourceId === "__wipe__") {
    const emptyB64 = bridge?.encodeNdef("empty", "", "") || "";
    return emptyB64 ? { ndefBase64: emptyB64, label: "清空实体贴纸", size: base64ByteLength(emptyB64) } : null;
  }
  if (sourceId === "__scanned__" && scannedData?.hasNdef) {
    const rawSum = (scannedData.summary || "NFC 数据").trim();
    const shortSum = rawSum.length > 36 ? rawSum.slice(0, 36) + "…" : rawSum;
    return {
      ndefBase64: scannedData.ndefBase64,
      label: `刚读取 · ${shortSum}`,
      size: base64ByteLength(scannedData.ndefBase64),
    };
  }
  const card = cards.find((c) => c.id === sourceId);
  if (card?.ndefBase64) {
    return {
      ndefBase64: card.ndefBase64,
      label: card.name,
      size: base64ByteLength(card.ndefBase64),
    };
  }
  return null;
}

function updateWriteUi() {
  const armed = Boolean(hwState.writeMode);
  const resolved = resolveWritePayload(selectedWriteSourceId);
  const toggleBtn = el("write-toggle");
  const radar = el("write-radar");

  toggleBtn.disabled = !resolved;
  if (!resolved) {
    toggleBtn.textContent = "等待选卡";
    toggleBtn.classList.remove("is-scanning");
  } else {
    toggleBtn.textContent = armed ? "停止写入" : "开始写入";
    toggleBtn.classList.toggle("is-scanning", armed);
  }

  radar.classList.toggle("is-scanning", armed);
  if (armed && resolved) {
    el("write-radar-title").textContent = `写入中：${resolved.label}`;
    el("write-radar-sub").textContent = `数据 ${resolved.size} B · 将空白或可写实体贴纸贴在手机背面保持 1 秒`;
  } else if (resolved) {
    el("write-radar-title").textContent = `已选择：${resolved.label}`;
    el("write-radar-sub").textContent = "当前未开启写入拦截 · 点击右上角「开始写入」后再贴近贴纸";
  } else {
    el("write-radar-title").textContent = "选择下方要写入的 NFC 数据";
    el("write-radar-sub").textContent = userSettings.autoWrite
      ? "选中后将空白或可写实体贴纸贴在手机背面即可写入"
      : "选中后点击右上角「开始写入」才会拦截并覆写贴纸";
  }

  const wipeBtn = el("write-wipe-btn");
  wipeBtn.classList.toggle("is-active-mode", selectedWriteSourceId === "__wipe__");
}

function armSelectedWriteSource() {
  const resolved = resolveWritePayload(selectedWriteSourceId);
  if (!resolved) {
    bridge?.stopWriteMode();
    updateWriteUi();
    return;
  }
  writeSessionCount = 0;
  el("write-result-bar").hidden = true;
  el("write-radar").classList.remove("is-success", "is-error");
  bridge?.startWriteMode(resolved.ndefBase64, resolved.label);
  updateWriteUi();
}

function renderWriteSources() {
  const list = el("write-source-list");
  list.replaceChildren();

  const items = [];
  if (scannedData?.hasNdef) {
    items.push({
      id: "__scanned__",
      name: "刚读取的贴纸",
      sub: scannedData.summary || "原始 NDEF 数据",
      theme: "sage",
      bgImage: "",
      size: base64ByteLength(scannedData.ndefBase64),
      writable: true,
    });
  }

  for (const card of cards) {
    items.push({
      id: card.id,
      name: card.name,
      sub: card.ndefBase64 ? (card.summary || "NDEF 数据") : "仅卡号 UID（普通贴纸 UID 只读）",
      theme: card.theme || "copper",
      bgImage: card.bgImage || "",
      size: base64ByteLength(card.ndefBase64),
      writable: Boolean(card.ndefBase64),
    });
  }

  // If previously selected card was deleted, clear selection
  if (selectedWriteSourceId && selectedWriteSourceId !== "__wipe__" && !resolveWritePayload(selectedWriteSourceId)) {
    selectedWriteSourceId = "";
  }

  el("write-empty").hidden = items.length > 0;

  for (const it of items) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "write-source-item" + (selectedWriteSourceId === it.id ? " is-selected" : "");
    btn.disabled = !it.writable;

    const swatch = document.createElement("div");
    swatch.className = "source-swatch";
    swatch.dataset.themeCard = it.theme;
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
    const nameSpan = document.createElement("span");
    nameSpan.className = "source-name";
    nameSpan.textContent = it.name;
    const metaSpan = document.createElement("span");
    metaSpan.className = "source-meta";
    metaSpan.textContent = it.writable ? `${it.size} B` : "仅 UID";
    titleRow.append(nameSpan, metaSpan);

    const subSpan = document.createElement("span");
    subSpan.className = "source-sub";
    subSpan.textContent = it.sub;

    body.append(titleRow, subSpan);
    btn.append(swatch, body);

    btn.addEventListener("click", () => {
      if (!it.writable) return;
      selectedWriteSourceId = it.id;
      renderWriteSources();
      if (userSettings.autoWrite || hwState.writeMode) {
        armSelectedWriteSource();
      }
      try { bridge?.triggerHaptic?.(false); } catch {}
    });

    list.append(btn);
  }

  updateWriteUi();
}

el("write-toggle").addEventListener("click", () => {
  if (hwState.writeMode) {
    bridge?.stopWriteMode();
  } else {
    armSelectedWriteSource();
  }
});

el("write-wipe-btn").addEventListener("click", () => {
  if (selectedWriteSourceId === "__wipe__") {
    selectedWriteSourceId = "";
    bridge?.stopWriteMode();
    renderWriteSources();
  } else {
    selectedWriteSourceId = "__wipe__";
    renderWriteSources();
    if (userSettings.autoWrite || hwState.writeMode) {
      armSelectedWriteSource();
    }
  }
});

el("scan-direct-write").addEventListener("click", () => {
  if (!scannedData?.hasNdef) return;
  selectedWriteSourceId = "__scanned__";
  if (landscapeMedia.matches) {
    selectSplitTab("write", true, true);
  } else {
    selectTab("write", true);
  }
});

// ---------------------------------------------------------------------------
// 9. Custom Background Picker Helpers
// ---------------------------------------------------------------------------
function renderCreateBgPreview() {
  const hasBg = Boolean(createBgFile);
  el("create-bg-preview").hidden = !hasBg;
  el("create-clear-bg").hidden = !hasBg;
  el("create-pick-bg").textContent = hasBg ? "更换图片" : "上传背景图";
  if (hasBg) el("create-bg-img").src = bgUrlFor(createBgFile);
  else el("create-bg-img").removeAttribute("src");
  updateClearButtonState();
}

function renderEditBgPreview() {
  const hasBg = Boolean(editBgFile);
  el("edit-bg-preview").hidden = !hasBg;
  el("edit-clear-bg").hidden = !hasBg;
  el("edit-pick-bg").textContent = hasBg ? "更换图片" : "上传背景图";
  if (hasBg) el("edit-bg-img").src = bgUrlFor(editBgFile);
  else el("edit-bg-img").removeAttribute("src");
}

el("create-pick-bg").addEventListener("click", () => bridge?.pickCardImage("create"));
el("create-clear-bg").addEventListener("click", () => {
  if (createBgFile) { bridge?.deleteCardImage(createBgFile); createBgFile = ""; }
  renderCreateBgPreview();
});

el("edit-pick-bg").addEventListener("click", () => bridge?.pickCardImage("edit"));
el("edit-clear-bg").addEventListener("click", () => {
  editBgFile = "";
  renderEditBgPreview();
});

// ---------------------------------------------------------------------------
// 10. Read Form & One-Tap Clear
// ---------------------------------------------------------------------------
function updateScanUi() {
  const on = Boolean(hwState.scanMode);
  const toggleBtn = el("scan-toggle");
  const radar = el("radar-box");
  toggleBtn.textContent = on ? "停止读取" : "开始读取";
  toggleBtn.classList.toggle("is-scanning", on);
  radar.classList.toggle("is-scanning", on);
  el("radar-title").textContent = on ? "读取中 · 请贴近 NFC 贴纸" : "未开启读取拦截";
  el("radar-sub").textContent = on
    ? "已拦截系统跳转，贴近手机背面即可静默读取"
    : "当前碰贴纸会正常跳转；点击「开始读取」后再贴近读卡";
}

function updateClearButtonState() {
  const hasContent = Boolean(
    scannedData ||
    createBgFile ||
    el("card-name").value.trim() ||
    el("input-url").value.trim() ||
    el("input-text").value.trim() ||
    el("input-ssid").value.trim() ||
    el("input-pass").value ||
    el("input-uid").value.trim() ||
    el("create-hide-info").checked
  );
  el("clear-form").disabled = !hasContent;
}

function clearCreateForm(showFeedback = false, deleteStagedBg = true) {
  el("card-name").value = "";
  el("input-url").value = "";
  el("input-text").value = "";
  el("input-ssid").value = "";
  el("input-pass").value = "";
  el("input-uid").value = "";
  el("create-hide-info").checked = Boolean(userSettings.defaultHide);
  if (deleteStagedBg && createBgFile) bridge?.deleteCardImage(createBgFile);
  createBgFile = "";
  renderCreateBgPreview();
  scannedData = null;
  el("scan-preview").hidden = true;
  el("scan-direct-write").hidden = true;
  setFormStatus(showFeedback ? "已清除当前填写内容" : "", false);
  updateClearButtonState();
  renderWriteSources();
  if (showFeedback) {
    try { bridge?.triggerHaptic?.(false); } catch {}
  }
}

el("clear-form").addEventListener("click", () => clearCreateForm(true, true));

for (const id of ["card-name", "input-url", "input-text", "input-ssid", "input-pass", "input-uid", "create-hide-info"]) {
  el(id).addEventListener("input", updateClearButtonState);
  el(id).addEventListener("change", updateClearButtonState);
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
    el("scan-direct-write").hidden = true;
    setKind(btn.dataset.kind);
    updateClearButtonState();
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
    if (!uid) { setFormStatus("纯 UID 模式请先读取贴纸或输入卡号", true); return; }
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
    bgImage: createBgFile,
    hideInfo: el("create-hide-info").checked,
    createdAt: Date.now(),
  };

  cards.push(card);
  saveCards();
  renderWallet();
  renderWriteSources();
  clearCreateForm(false, false);
  selectTab("cards");
});

// ---------------------------------------------------------------------------
// 11. Edit Existing Card Sheet (Includes One-Tap「写入到实体 NFC 贴纸」)
// ---------------------------------------------------------------------------
function setEditStatus(msg, error = false) {
  const node = el("edit-status");
  node.textContent = msg;
  node.dataset.error = String(error);
}

function setEditSwatch(theme) {
  editSwatch = theme || "copper";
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
  editSheetOpen = true;
  editTempBgFiles = [];
  editBgFile = card.bgImage || "";
  setEditStatus("", false);

  el("edit-kind-badge").textContent = kindLabel(card.kind);
  el("edit-name").value = card.name || "";
  el("edit-uid").value = card.uid || "";
  el("edit-hide-info").checked = Boolean(card.hideInfo);
  setEditSwatch(card.theme || "copper");
  renderEditBgPreview();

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

  const canLocalTrigger = Boolean(card.ndefBase64 || (card.kind !== "uid" && card.payloadText));
  el("edit-local-trigger").hidden = !canLocalTrigger;
  el("edit-write-tag").hidden = !card.ndefBase64;

  const uidBtn = el("edit-sim-uid");
  if (card.uid) {
    uidBtn.hidden = false;
    uidBtn.textContent = card.id === hwState.activeRootCardId
      ? "当前 UID 已生效（点此还原）"
      : `Root 模拟卡号 ${card.uid}`;
  } else {
    uidBtn.hidden = true;
  }

  el("edit-backdrop").classList.add("is-open");
  el("edit-backdrop").setAttribute("aria-hidden", "false");
  el("edit-sheet").removeAttribute("inert");
  el("edit-sheet").classList.add("is-open");
  el("edit-sheet").setAttribute("aria-hidden", "false");
  syncSheetDepthClass();
  syncBackInterceptor();
}

function closeEditSheet(committed = false) {
  if (!committed) {
    for (const tmp of editTempBgFiles) bridge?.deleteCardImage(tmp);
  }
  editTempBgFiles = [];
  editBgFile = "";
  editSheetOpen = false;
  editingCardId = null;
  el("edit-backdrop").classList.remove("is-open");
  el("edit-backdrop").setAttribute("aria-hidden", "true");
  el("edit-sheet").classList.remove("is-open");
  el("edit-sheet").setAttribute("aria-hidden", "true");
  el("edit-sheet").setAttribute("inert", "");
  syncSheetDepthClass();
  syncBackInterceptor();
}

el("edit-backdrop").addEventListener("click", () => closeEditSheet(false));
el("edit-close").addEventListener("click", () => closeEditSheet(false));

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

  const prevBg = card.bgImage || "";
  const finalBg = editBgFile || "";
  for (const tmp of editTempBgFiles) {
    if (tmp !== finalBg) bridge?.deleteCardImage(tmp);
  }
  if (prevBg && prevBg !== finalBg) bridge?.deleteCardImage(prevBg);

  card.name = newName;
  card.uid = uidRes.uid;
  card.theme = editSwatch;
  card.bgImage = finalBg;
  card.hideInfo = el("edit-hide-info").checked;
  card.ndefBase64 = newNdef;
  card.summary = newSummary;
  card.payloadText = newPayload;
  card.wifiPass = newWifiPass;

  saveCards();
  if (card.id === hwState.activeHceId && card.ndefBase64) {
    bridge?.activateHceCard(card.id, card.name || "NFC 贴纸", card.ndefBase64);
  }
  renderWallet();
  renderWriteSources();
  closeEditSheet(true);
});

el("edit-local-trigger").addEventListener("click", () => {
  const card = cards.find((c) => c.id === editingCardId);
  if (!card) return;
  closeEditSheet(false);
  try {
    const rawRes = bridge?.triggerLocalCard?.(
      card.ndefBase64 || "",
      card.kind || "",
      card.payloadText || card.summary || "",
      card.wifiPass || "",
      card.uid || ""
    );
    const res = rawRes ? JSON.parse(rawRes) : { ok: false, message: "当前环境不支持本机触发" };
    showToast(res.message || (res.ok ? "已本机触发" : "本机触发失败"), !res.ok);
  } catch {
    showToast("本机触发异常，请检查卡片内容", true);
  }
});

el("edit-write-tag").addEventListener("click", () => {
  const card = cards.find((c) => c.id === editingCardId);
  if (!card || !card.ndefBase64) return;
  const cardId = card.id;
  if (emuState.focusCardId) stopAllEmulationAndCloseFocus(true);
  closeEditSheet(false);
  selectedWriteSourceId = cardId;
  if (landscapeMedia.matches) {
    selectSplitTab("write", true, true);
  } else {
    selectTab("write", true);
  }
});

el("edit-sim-uid").addEventListener("click", () => {
  const card = cards.find((c) => c.id === editingCardId);
  if (!card || !card.uid) return;
  if (card.id === hwState.activeRootCardId) {
    if (emuState.inlineCardId === card.id) emuState.inlineCardId = "";
    setRootStatus("正在还原系统默认 UID…", false);
    bridge?.restoreRootUidAsync();
  } else {
    emuState.inlineCardId = card.id;
    emuState.activeCardId = card.id;
    emuState.mode = "inline";
    syncWalletCardStates();
    setRootStatus(`正在写入静态 UID ${card.uid}…`, false);
    bridge?.applyRootUidAsync(card.id, card.uid, card.sak || "");
  }
  closeEditSheet(false);
});

el("edit-copy").addEventListener("click", () => {
  const card = cards.find((c) => c.id === editingCardId);
  if (!card) return;
  const text = [card.name, card.summary, card.uid ? `UID: ${card.uid}` : ""].filter(Boolean).join(" | ");
  bridge?.copyText(text);
  closeEditSheet(false);
});

el("edit-delete").addEventListener("click", () => {
  if (!editingCardId) return;
  const delId = editingCardId;
  const target = cards.find((c) => c.id === delId);
  if (target?.bgImage) bridge?.deleteCardImage(target.bgImage);
  if (delId === emuState.inlineCardId) emuState.inlineCardId = "";
  if (delId === emuState.focusCardId) {
    stopAllEmulationAndCloseFocus();
  } else if (delId === hwState.activeHceId) {
    hwState.lastApduStatus = "";
    bridge?.stopHceEmulation();
  }
  if (delId === selectedWriteSourceId) {
    selectedWriteSourceId = "";
    bridge?.stopWriteMode();
  }
  cards = cards.filter((c) => c.id !== delId);
  saveCards();
  renderWallet();
  renderWriteSources();
  closeEditSheet(false);
});

// ---------------------------------------------------------------------------
// 12. Unified Settings Sheet (Appearance, NFC, Root Engine)
// ---------------------------------------------------------------------------
function setSettingsSheetOpen(open) {
  settingsSheetOpen = Boolean(open);
  const sheet = el("settings-sheet");
  el("settings-backdrop").classList.toggle("is-open", settingsSheetOpen);
  el("settings-backdrop").setAttribute("aria-hidden", String(!settingsSheetOpen));
  if (settingsSheetOpen) {
    sheet.removeAttribute("inert");
  } else {
    sheet.setAttribute("inert", "");
  }
  sheet.classList.toggle("is-open", settingsSheetOpen);
  sheet.setAttribute("aria-hidden", String(!settingsSheetOpen));
  el("settings-pill").setAttribute("aria-expanded", String(settingsSheetOpen));
  syncSheetDepthClass();
  syncBackInterceptor();

  // Never run su / DOM rebuild during the slide-in animation; use cached probe or defer until settled
  clearTimeout(rootProbeDeferredTimer);
  if (settingsSheetOpen && !hasProbedRoot) {
    rootProbeDeferredTimer = setTimeout(() => {
      if (settingsSheetOpen && !hasProbedRoot) bridge?.probeRootAsync();
    }, 420);
  }
}

el("settings-pill").addEventListener("click", () => setSettingsSheetOpen(!settingsSheetOpen));
el("settings-backdrop").addEventListener("click", () => setSettingsSheetOpen(false));
el("settings-close").addEventListener("click", () => setSettingsSheetOpen(false));

// Smooth Finger-Tracking Pull-to-Dismiss for Bottom Sheets (with live backdrop & shell depth sync)
function bindSheetDragDismiss(sheetEl, backdropEl, onDismiss) {
  let tracking = false;
  let dragging = false;
  let startY = 0;
  let lastY = 0;
  let lastT = 0;
  let velocity = 0;
  const shellEl = document.querySelector(".shell");

  sheetEl.addEventListener("pointerdown", (e) => {
    if (e.button && e.button !== 0) return;
    if (e.target.closest("input, select, textarea, button, summary")) return;
    const onHandle = Boolean(e.target.closest(".sheet-handle, .sheet-head"));
    if (!onHandle && sheetEl.scrollTop > 2) return;
    tracking = true;
    dragging = false;
    startY = e.clientY;
    lastY = startY;
    lastT = performance.now();
    velocity = 0;
  });

  sheetEl.addEventListener("pointermove", (e) => {
    if (!tracking) return;
    const dy = e.clientY - startY;
    if (!dragging) {
      if (dy > 8 && sheetEl.scrollTop <= 2) {
        dragging = true;
        sheetEl.classList.add("is-sheet-dragging");
        backdropEl?.classList.add("is-sheet-dragging");
        document.body.classList.add("is-sheet-dragging-live");
      } else if (dy < -8) {
        tracking = false;
        return;
      } else {
        return;
      }
    }
    const now = performance.now();
    const dt = Math.max(1, now - lastT);
    velocity = (e.clientY - lastY) / dt;
    lastY = e.clientY;
    lastT = now;

    // Gentle rubber-band resistance if pulled slightly above origin
    const offset = dy >= 0 ? dy : dy * 0.14;
    sheetEl.style.transform = `translate3d(-50%, ${offset}px, 0)`;

    const progress = Math.max(0, Math.min(1, dy / Math.max(220, sheetEl.offsetHeight * 0.65)));
    if (backdropEl) backdropEl.style.opacity = String(1 - progress * 0.85);
    if (shellEl) {
      const s = 0.968 + progress * 0.032;
      shellEl.style.transform = `scale(${s.toFixed(4)})`;
    }
  });

  const endDrag = () => {
    if (!tracking) return;
    tracking = false;
    if (!dragging) return;
    dragging = false;
    sheetEl.classList.remove("is-sheet-dragging");
    backdropEl?.classList.remove("is-sheet-dragging");
    document.body.classList.remove("is-sheet-dragging-live");
    const dy = lastY - startY;
    sheetEl.style.transform = "";
    if (backdropEl) backdropEl.style.opacity = "";
    if (shellEl) {
      shellEl.style.transform = "";
    }
    if (dy > 90 || velocity > 0.50) {
      onDismiss();
    }
  };

  sheetEl.addEventListener("pointerup", endDrag);
  sheetEl.addEventListener("pointercancel", endDrag);
}

bindSheetDragDismiss(el("edit-sheet"), el("edit-backdrop"), () => closeEditSheet(false));
bindSheetDragDismiss(el("settings-sheet"), el("settings-backdrop"), () => setSettingsSheetOpen(false));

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

el("copy-root-log").addEventListener("click", () => {
  bridge?.copyText(el("root-log").textContent || "");
  setRootStatus("已复制执行日志", false);
});

el("open-nfc-settings").addEventListener("click", () => bridge?.openNfcSettings());

// ---------------------------------------------------------------------------
// 13. Native Events (Back, NFC Read, NFC Write, Image Picker, Root)
// ---------------------------------------------------------------------------
window.__vaultEvents = {
  onBackPressed() {
    handleNativeBack();
  },

  onCardImagePicked(info) {
    if (!info || info.cancelled) return;
    if (!info.ok || !info.fileName) {
      if (info.target === "edit") setEditStatus("图片读取失败，请重试", true);
      else setFormStatus("图片读取失败，请重试", true);
      return;
    }

    if (info.target === "edit") {
      editTempBgFiles.push(info.fileName);
      editBgFile = info.fileName;
      renderEditBgPreview();
    } else {
      if (createBgFile) bridge?.deleteCardImage(createBgFile);
      createBgFile = info.fileName;
      renderCreateBgPreview();
    }
    try { bridge?.triggerHaptic?.(false); } catch {}
  },

  onBackgroundStopped() {
    hwState.activeHceId = "";
    hwState.lastApduStatus = "";
    emuState.mode = "idle";
    emuState.activeCardId = "";
    emuState.inlineCardId = "";
    emuState.closingCardId = "";
    if (emuState.focusCardId || emuState.activeAnim) {
      flipGen++;
      cancelActiveFlipAnim();
      emuState.focusCardId = "";
      const stageEl = el("focus-stage");
      stageEl.classList.remove("is-open", "is-closing", "is-stage-mounted");
      stageEl.setAttribute("aria-hidden", "true");
      el("focus-beacon").classList.remove("is-tapped");
      clearStackParting();
      clearFlipHiddenCards();
      try { bridge?.setKeepScreenOn?.(false); } catch {}
      syncBackInterceptor();
    }
    syncWalletCardStates();
  },

  onHardwareStatus(state) {
    hwState = { ...hwState, ...state };
    if (!hasInitialHwSync) {
      hasInitialHwSync = true;
      if (hwState.activeHceId && !emuState.focusCardId && !emuState.closingCardId) {
        emuState.mode = "inline";
        emuState.activeCardId = hwState.activeHceId;
        emuState.inlineCardId = hwState.activeHceId;
      } else if (hwState.activeRootCardId && !emuState.focusCardId && !emuState.closingCardId) {
        emuState.mode = "inline";
        emuState.activeCardId = hwState.activeRootCardId;
        emuState.inlineCardId = hwState.activeRootCardId;
      }
    } else if (emuState.inlineCardId &&
      emuState.inlineCardId !== hwState.activeHceId &&
      emuState.inlineCardId !== hwState.activeRootCardId) {
      emuState.inlineCardId = "";
      if (emuState.mode === "inline") {
        emuState.mode = "idle";
        emuState.activeCardId = "";
      }
    }
    if (typeof state.backgroundEmulation === "boolean") {
      userSettings.bgEmulation = state.backgroundEmulation;
      const bgCheck = el("setting-bg-emulation");
      if (bgCheck) bgCheck.checked = state.backgroundEmulation;
    }
    const nfcOn = Boolean(hwState.nfcSupported && hwState.nfcEnabled);
    el("nfc-dot").dataset.on = String(nfcOn);
    el("nfc-label").textContent = !hwState.nfcSupported ? "无 NFC" : (nfcOn ? "NFC 就绪" : "NFC 关闭");
    el("nfc-off-banner").hidden = nfcOn;
    if (hwState.deviceModel) el("dev-model").textContent = hwState.deviceModel;
    el("root-active-uid").textContent = hwState.activeRootUid || "系统默认";
    updateScanUi();
    updateWriteUi();
    // In-place sync only — NEVER tear down & rebuild card DOM during animations
    syncWalletCardStates();
  },

  onTagScanned(info) {
    scannedData = info;
    el("scan-preview").hidden = false;
    el("scan-uid").textContent = info.uid || "未读取";
    const capText = info.maxSize > 0 ? `${info.maxSize} B${info.writable ? " 可写" : " 只读"}` : "";
    el("scan-tech").textContent = [info.techs, info.sak ? `SAK ${info.sak}` : "", capText].filter(Boolean).join(" · ") || "—";
    el("scan-content").textContent = info.hasNdef ? info.summary : "无 NDEF 内容（空白贴纸或纯 UID 卡）";
    el("scan-direct-write").hidden = !info.hasNdef;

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
    setFormStatus("已静默读取，可保存到卡包或直接写入其他实体贴纸", false);
    updateClearButtonState();
    renderWriteSources();
  },

  onTagWritten(res) {
    const bar = el("write-result-bar");
    const radar = el("write-radar");
    const ok = Boolean(res?.ok);

    bar.hidden = false;
    bar.dataset.ok = String(ok);
    radar.classList.remove("is-success", "is-error");
    radar.classList.add(ok ? "is-success" : "is-error");

    if (ok) {
      writeSessionCount += 1;
      el("write-result-msg").textContent = `${res.message}${res.uid ? ` · UID ${res.uid}` : ""}（可移开或继续贴下一张）`;
      el("write-count-badge").hidden = false;
      el("write-count-badge").textContent = `已写 ${writeSessionCount} 张`;
    } else {
      el("write-result-msg").textContent = res?.message || "写入失败，请重新贴近贴纸";
    }

    clearTimeout(window.__writeFlashTimer);
    window.__writeFlashTimer = setTimeout(() => {
      radar.classList.remove("is-success", "is-error");
    }, 2400);
  },

  onApduStatus(info) {
    if (info?.message) {
      hwState.lastApduStatus = info.message;
      if (emuState.focusCardId) renderFocusStage();
    }
  },

  onEmulationTapped() {
    const beacon = el("focus-beacon");
    if (beacon) {
      beacon.classList.remove("is-tapped");
      void beacon.offsetWidth;
      beacon.classList.add("is-tapped");
    }

    const activeQuickBtns = [...document.querySelectorAll(".quick-emulate-btn.is-active")];
    for (const btn of activeQuickBtns) {
      btn.classList.remove("is-tapped");
      void btn.offsetWidth;
      btn.classList.add("is-tapped");
    }

    clearTimeout(window.__tapTimer);
    window.__tapTimer = setTimeout(() => {
      beacon?.classList.remove("is-tapped");
      for (const btn of document.querySelectorAll(".quick-emulate-btn.is-tapped")) {
        btn.classList.remove("is-tapped");
      }
    }, 1800);
  },

  onRootProbe(info) {
    hasProbedRoot = true;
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
renderCreateBgPreview();
renderWriteSources();
el("create-hide-info").checked = Boolean(userSettings.defaultHide);
updateClearButtonState();
requestAnimationFrame(() => { updateDockIndicator(true); syncTopbarScrolled(); });
checkFirstLaunchDisclaimer();
syncBackInterceptor();
setTimeout(() => { if (!hasProbedRoot) bridge?.probeRootAsync(); }, 500);
