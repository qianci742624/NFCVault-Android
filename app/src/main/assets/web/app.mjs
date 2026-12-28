import { renderQrSvg } from "./qr.mjs";
import { setupAppearance } from "./appearance.mjs";
import { createMotion } from "./motion.mjs";
import { setupLayouts, computeNearestSlotIndex } from "./layouts.mjs";
import {
  commitCardsTransaction,
  createWriteSessionController,
  deleteImageIfUnused,
  logError,
  normalizeCardPrivacy,
  parseStoredCardsJson,
  persistCardsRaw,
  validateCardEncoding,
} from "./storage.mjs";
import { createHistoryStore } from "./history.mjs";
import { bridge, hwState } from "./nfc.mjs";
import { syncWalletEmulationBadges, triggerInlineTapFeedback } from "./wallet.mjs";
import { cleanupOrphanBgImages } from "./editor.mjs";
import { initSyncAndSecurity } from "./sync.mjs";
import { createLabController, parseSharedLinkText } from "./lab.mjs";
import { createProToolsController } from "./pro_tools.mjs";
const THEME_KEY = "nfcvault-theme";
const rootEl = document.documentElement;
const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");
const landscapeMedia = window.matchMedia("(min-width: 720px), (orientation: landscape) and (min-width: 560px)");

const el = (id) => document.getElementById(id);

let cards = [];
let currentTab = "cards";      // cards | read | write | settings
let splitTab = "read";         // read | write (landscape right pane)
let currentKind = "url";
let labCtrl = null;
let proToolsCtrl = null;
let syncCtrl = null;
let walletSearchQuery = "";
let walletFilterMode = "all";
let walletSearchOpen = false;
let isPageScrollLocked = false;
let lockedScrollY = 0;
let focusSessionToken = 0;
let cardsReadOnly = false;
let cardsCorruptRaw = "";
let cardsReadOnlyReason = "";
const writeSessionCtrl = createWriteSessionController();
let pendingStickerSync = null; // { cardId, expectedTag }
let editModeType = "url";
let editInitialAar = "";
let editInitialBt = null;
let editInitialVcard = null;
const CARD_THEMES = ["copper", "glacier", "sage", "sand", "obsidian", "clay", "pearl"];
const THEME_FAMILY = {
  copper: "warm",
  clay: "warm",
  sand: "light",
  pearl: "light",
  obsidian: "dark",
  glacier: "cool",
  sage: "green",
};

function pickNextCardTheme(list = cards) {
  const counts = Object.fromEntries(CARD_THEMES.map((t) => [t, 0]));
  for (const c of list) {
    if (c?.theme && counts[c.theme] !== undefined) counts[c.theme] += 1;
  }
  const last = list.length ? list[list.length - 1]?.theme : null;
  const prev2 = list.length > 1 ? list[list.length - 2]?.theme : null;
  let best = CARD_THEMES[0];
  let bestScore = Infinity;
  for (let i = 0; i < CARD_THEMES.length; i++) {
    const t = CARD_THEMES[i];
    let score = counts[t] * 12 + i * 0.1;
    if (last) {
      if (t === last) score += 1000;
      else if (THEME_FAMILY[t] && THEME_FAMILY[t] === THEME_FAMILY[last]) score += 320;
    }
    if (prev2) {
      if (t === prev2) score += 90;
      else if (THEME_FAMILY[t] && THEME_FAMILY[t] === THEME_FAMILY[prev2]) score += 30;
    }
    if (score < bestScore) {
      bestScore = score;
      best = t;
    }
  }
  return best;
}

function nextAutoCardName(base) {
  const used = new Set(cards.map((c) => (c?.name || "").trim()));
  let n = 1;
  while (used.has(`${base}${n}`)) n += 1;
  return `${base}${n}`;
}

function setCreateSwatch(theme) {
  selectedSwatch = CARD_THEMES.includes(theme) ? theme : pickNextCardTheme();
  for (const s of document.querySelectorAll("#create-swatches .swatch")) {
    const selected = s.dataset.themeCard === selectedSwatch;
    s.classList.toggle("is-selected", selected);
    s.setAttribute("aria-pressed", String(selected));
  }
}

let selectedSwatch = "copper";
let editSwatch = "copper";
let editPattern = "none";
const VALID_CARD_PATTERNS = new Set(["none", "chevron", "topo", "wave", "glyph"]);
const CARD_THEME_HEX = {
  copper: "#b5633a",
  obsidian: "#24262b",
  sage: "#2b6e5d",
  glacier: "#32618c",
  alipay: "#1677ff",
  sand: "#e3d6bc",
  clay: "#915249",
  pearl: "#e7e6e1",
  wechat: "#07c160",
  crimson: "#d13b47",
  indigo: "#5856d6",
  amber: "#d97724",
  teal: "#0f8f9e",
};
function isHexColor(v) {
  return /^#[0-9a-f]{6}$/i.test(String(v || "").trim());
}
function isLightHex(hex) {
  if (!isHexColor(hex)) return false;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) > 0.56;
}
function applyCardThemeVisual(elNode, theme) {
  if (!elNode) return;
  const raw = String(theme || "copper").trim();
  if (isHexColor(raw)) {
    const hex = raw.toLowerCase();
    elNode.dataset.cardTheme = isLightHex(hex) ? "custom-light" : "custom-dark";
    elNode.style.setProperty("--card-color", hex);
  } else {
    elNode.dataset.cardTheme = CARD_THEME_HEX[raw] ? raw : "copper";
    elNode.style.removeProperty("--card-color");
  }
}
const glyphBitmapCache = new Map();
function mixRgbHex(baseHex, inkHex, ratio) {
  const b = [1, 3, 5].map((i) => parseInt(baseHex.slice(i, i + 2), 16));
  const k = [1, 3, 5].map((i) => parseInt(inkHex.slice(i, i + 2), 16));
  const r = Math.round(b[0] * (1 - ratio) + k[0] * ratio);
  const g = Math.round(b[1] * (1 - ratio) + k[1] * ratio);
  const bl = Math.round(b[2] * (1 - ratio) + k[2] * ratio);
  return `rgb(${r},${g},${bl})`;
}
function resolveCardGlyph(card) {
  const custom = [...String(card?.patternText || "").trim()].slice(0, 2).join("");
  if (custom) return custom;
  const first = [...String(card?.name || "").trim()][0];
  return first || "卡";
}
function getGlyphBitmapUrl(glyph, theme, sameTone = false) {
  const darkUi = rootEl.dataset.effective === "dark";
  let baseHex = isHexColor(theme)
    ? theme.toLowerCase()
    : ((theme === "pearl" && darkUi) ? "#e2e1dc" : (CARD_THEME_HEX[theme] || "#32618c"));
  if (sameTone) {
    const b = [1, 3, 5].map((i) => Math.round(parseInt(baseHex.slice(i, i + 2), 16) * 0.91));
    baseHex = "#" + b.map((v) => v.toString(16).padStart(2, "0")).join("");
  }
  const isLight = isHexColor(theme) ? isLightHex(baseHex) : (theme === "pearl" || theme === "sand");
  const fontFam = getComputedStyle(rootEl).getPropertyValue("--font-sans").trim() || "sans-serif";
  const key = `${glyph}|${baseHex}|${isLight ? "L" : "D"}|${fontFam.slice(0, 24)}`;
  const cached = glyphBitmapCache.get(key);
  if (cached) return cached;

  const scale = 2; // crisp 2x retina bitmap (680x428), rendered once & GPU-cached
  const cw = 340, ch = 214;
  const canvas = document.createElement("canvas");
  canvas.width = cw * scale;
  canvas.height = ch * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  ctx.scale(scale, scale);

  const inkHex = isLight ? "#1f2024" : "#ffffff";
  const isTwo = [...glyph].length > 1;
  const cx = isTwo ? 216 : 230;
  const cy = isTwo ? 124 : 128;
  const size = isTwo ? 112 : 164;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((-8 * Math.PI) / 180);
  ctx.font = `800 ${size}px ${fontFam}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  const count = 14;
  for (let i = count - 1; i >= 0; i--) {
    const w = 18 + i * 24;
    const t = i / (count - 1);
    const ratio = isLight ? (0.145 - t * 0.10) : (0.23 - t * 0.16);
    ctx.strokeStyle = mixRgbHex(baseHex, inkHex, ratio);
    ctx.lineWidth = w;
    ctx.strokeText(glyph, 0, 0);

    ctx.strokeStyle = baseHex;
    ctx.fillStyle = baseHex;
    ctx.lineWidth = w - 3.0;
    ctx.strokeText(glyph, 0, 0);
    ctx.fillText(glyph, 0, 0);
  }
  ctx.fillStyle = mixRgbHex(baseHex, inkHex, isLight ? 0.13 : 0.20);
  ctx.fillText(glyph, 0, 0);
  ctx.restore();

  const url = canvas.toDataURL("image/png");
  if (glyphBitmapCache.size > 40) glyphBitmapCache.clear();
  glyphBitmapCache.set(key, url);
  return url;
}
function normalizeCardPattern(v) {
  return VALID_CARD_PATTERNS.has(v) ? v : "none";
}
function getDefaultCardPattern() {
  return normalizeCardPattern(rootEl.dataset.defaultCardPattern || "none");
}
const DEFAULT_BG_STYLE = {
  opacity: 100,
  scale: 100,
  posX: 50,
  posY: 50,
  scrim: 35,
  blur: 0,
  ink: "auto",
  hideName: false,
};

function normalizeBgStyle(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const clampNum = (v, min, max, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  return {
    opacity: clampNum(s.opacity, 20, 100, DEFAULT_BG_STYLE.opacity),
    scale: clampNum(s.scale, 100, 220, DEFAULT_BG_STYLE.scale),
    posX: clampNum(s.posX, 0, 100, DEFAULT_BG_STYLE.posX),
    posY: clampNum(s.posY, 0, 100, DEFAULT_BG_STYLE.posY),
    scrim: clampNum(s.scrim, 0, 80, DEFAULT_BG_STYLE.scrim),
    blur: clampNum(s.blur, 0, 12, DEFAULT_BG_STYLE.blur),
    ink: ["auto", "light", "dark"].includes(s.ink) ? s.ink : "auto",
    hideName: Boolean(s.hideName),
  };
}

function applyCardBgStyle(cardEl, imgEl, scrimEl, rawStyle, hasCustomBg) {
  if (!cardEl) return;
  if (!hasCustomBg) {
    delete cardEl.dataset.bgInk;
    cardEl.classList.remove("is-pure-image");
    cardEl.style.removeProperty("--bg-scrim");
    cardEl.style.removeProperty("background");
    if (imgEl) {
      imgEl.style.opacity = "";
      imgEl.style.objectPosition = "";
      imgEl.style.transformOrigin = "";
      imgEl.style.transform = "";
      imgEl.style.filter = "";
    }
    if (scrimEl) scrimEl.style.removeProperty("--bg-scrim");
    return;
  }
  const st = normalizeBgStyle(rawStyle);
  const effectiveInk = st.ink === "auto" ? "light" : st.ink;
  cardEl.dataset.bgInk = effectiveInk;
  cardEl.classList.toggle("is-pure-image", st.hideName);
  // Blend translucent images into the card's theme color instead of milky gray / stack bleed
  if (st.opacity < 100) {
    cardEl.style.background = "var(--card-color, #24262b)";
  } else {
    cardEl.style.removeProperty("background");
  }
  const scrimAlpha = (st.scrim / 100).toFixed(3);
  cardEl.style.setProperty("--bg-scrim", scrimAlpha);
  if (scrimEl) scrimEl.style.setProperty("--bg-scrim", scrimAlpha);
  if (imgEl) {
    const bleed = st.blur > 0 ? (1 + st.blur * 0.015) : 1;
    const scaleVal = ((st.scale / 100) * bleed).toFixed(3);
    const posStr = `${st.posX.toFixed(1)}% ${st.posY.toFixed(1)}%`;
    imgEl.style.opacity = (st.opacity / 100).toFixed(2);
    imgEl.style.objectPosition = posStr;
    imgEl.style.transformOrigin = posStr;
    imgEl.style.transform = scaleVal !== "1.000" ? `scale(${scaleVal})` : "";
    imgEl.style.filter = st.blur > 0 ? `blur(${st.blur}px)` : "";
  }
}

let createBgStyle = { ...DEFAULT_BG_STYLE };
let editBgStyle = { ...DEFAULT_BG_STYLE };
let bgEditorOpen = false;
let bgEditorTarget = null;
let bgEditorCardId = "";
let pendingDirectBgCardId = "";
let cardMenuOpen = false;
let cardMenuCardId = "";
let cardMenuOpenedAt = 0;
let bgEditorDraft = { ...DEFAULT_BG_STYLE };
let editInitialWifi = null;
let editInitialPayload = "";

function describeCardNdef(card) {
  if (!card?.ndefBase64 || typeof bridge?.describeNdef !== "function") return null;
  try {
    const raw = bridge.describeNdef(card.ndefBase64);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function repairCardPayloadFromNdef(card) {
  if (!card || !card.ndefBase64 || card.kind === "uid") return false;
  let changed = false;
  // Clean up legacy bug where pure-AAR cards had payloadText overwritten with "android.com:pkg"
  if (card.aarPkg && String(card.payloadText || "").trim().toLowerCase() === "android.com:pkg") {
    card.payloadText = "";
    changed = true;
  }
  const uid = (card.uid || "").trim();
  const isPureAar = Boolean(card.aarPkg && !card.payloadText);
  const badPayload = !isPureAar && (!card.payloadText || (uid && card.payloadText.trim() === uid));
  const badSummary = !card.summary || (uid && card.summary.trim() === uid);
  const missingWifiPass = card.kind === "wifi" && !card.wifiPass;
  if (!badPayload && !badSummary && !missingWifiPass) return changed;
  const info = describeCardNdef(card);
  if (!info) return changed;
  const infoPayload = String(info.payloadText || "").trim();
  if (badPayload && infoPayload && infoPayload.toLowerCase() !== "android.com:pkg") {
    card.payloadText = infoPayload;
    changed = true;
  }
  if (badSummary && info.summary) { card.summary = info.summary; changed = true; }
  if (missingWifiPass && info.wifiPass) { card.wifiPass = info.wifiPass; changed = true; }
  return changed;
}
let focusOpenRenderTimer = null;
let focusSwitchAnim = null;
let focusSwitchToken = 0;
let focusSpringTimer = null;
let createBgFile = "";
let editBgFile = "";
let editTempBgFiles = [];
let scannedData = null;
let editingCardId = null;
let focusCardId = null;
let editSheetOpen = false;
let settingsSheetOpen = false;
let disclaimerOpen = false;
let disclaimerMandatory = false;
let selectSheetOpen = false;
let activeCustomSelect = null;
const customSelectMap = new WeakMap();
let detail = null;
const task = el("confirm-task");
const panel = el("vault-panel");
let pendingTask = null;
function confirmTask(title, copy, ok, action, danger = false) {
  if (task.open) return;
  pendingTask = action;
  el("task-title").textContent = title;
  el("task-copy").textContent = copy;
  const okBtn = el("task-ok");
  okBtn.textContent = ok;
  okBtn.classList.toggle("btn-danger", Boolean(danger));
  okBtn.classList.toggle("btn-soft", !danger);
  task.showModal();
  syncBackInterceptor();
}
function dismissTask() {
  pendingTask = null;
  const okBtn = el("task-ok");
  okBtn.classList.remove("btn-danger");
  okBtn.classList.add("btn-soft");
  if (task.open) task.close();
  syncBackInterceptor();
}
function bindDialogBackdropClose(dialogEl, onClose, canClose = () => true) {
  if (!dialogEl) return;
  let downOutside = false;
  const isOutside = (e) => {
    const r = dialogEl.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  dialogEl.addEventListener("pointerdown", (e) => {
    downOutside = e.target === dialogEl && isOutside(e);
  });
  dialogEl.addEventListener("click", (e) => {
    const shouldClose = downOutside && e.target === dialogEl && isOutside(e) && Boolean(canClose());
    downOutside = false;
    if (shouldClose) onClose();
  });
}

el("task-cancel").onclick = dismissTask;
task.oncancel = dismissTask;
bindDialogBackdropClose(task, dismissTask);
el("task-ok").onclick = () => {
  const run = pendingTask;
  dismissTask();
  run?.();
};
let settingsHomeScroll = 0;
let detailReturnTab = null;
let detailReturnWasDrawer = false;
let detailReturnScrollY = 0;
let detailEnterRaf = 0;
let detailEnterTimer = 0;
let themeDetailPrewarmed = false;

function stopWriteAndScanBeforeTools() {
  if (hwState.writeMode || writeSessionCtrl.isLocked()) {
    writeSessionCtrl.stop();
    try { bridge?.stopWriteMode?.(); } catch (err) { logError("app.stopWrite", err); }
    hwState.writeMode = false;
    updateWriteUi();
  }
  if (hwState.scanMode) {
    activeReadScanSessionId = "";
    try { bridge?.setScanMode?.(false); } catch (err) { logError("app.stopScan", err); }
    hwState.scanMode = false;
    updateScanUi();
  }
}

function prewarmThemeDetailOnce() {
  if (themeDetailPrewarmed || detail !== null) return;
  const themePage = el("detail-0");
  if (!themePage || !themePage.hidden) return;
  themeDetailPrewarmed = true;
  themePage.classList.add("is-prewarming");
  themePage.hidden = false;
  void themePage.offsetHeight;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      themePage.classList.remove("is-prewarming");
      if (detail !== "0") themePage.hidden = true;
    });
  });
}

function openDetail(button, opts = {}) {
  const nextDetail = button?.dataset.detail ?? null;
  if (detail === null && nextDetail !== null) {
    settingsHomeScroll = landscapeMedia.matches ? el("settings-sheet").scrollTop : window.scrollY;
  }
  const returningToTab = nextDetail === null && !opts.skipReturn && detailReturnTab;
  const returningFromDrawer = nextDetail === null && !opts.skipReturn && detailReturnWasDrawer;
  if (nextDetail === null) {
    detailReturnTab = null;
    detailReturnWasDrawer = false;
  } else if (!opts.preserveReturn) {
    detailReturnTab = null;
    detailReturnWasDrawer = false;
  }

  if (detailEnterRaf) { cancelAnimationFrame(detailEnterRaf); detailEnterRaf = 0; }
  if (detailEnterTimer) { clearTimeout(detailEnterTimer); detailEnterTimer = 0; }

  detail = nextDetail;
  rootEl.classList.toggle("in-detail", detail !== null);
  el("settings-home").hidden = detail !== null;
  el("detail-back").hidden = detail === null;
  el("detail-title").textContent = button?.querySelector("span")?.textContent || "设置";

  const targetId = detail !== null ? "detail-" + detail : "";
  let activePage = null;
  document.querySelectorAll(".detail").forEach((page) => {
    page.classList.remove("is-prewarming", "is-entering", "is-animating");
    if (page.id === targetId) {
      activePage = page;
    } else {
      page.hidden = true;
    }
  });
  if (activePage) {
    if (activePage.id === "detail-0") themeDetailPrewarmed = true;
    const motionOff = rootEl.dataset.motion === "off";
    if (motionOff) {
      activePage.hidden = false;
    } else {
      activePage.classList.add("is-entering");
      activePage.hidden = false;
      void activePage.offsetWidth;
      detailEnterRaf = requestAnimationFrame(() => {
        detailEnterRaf = 0;
        if (detail !== nextDetail || activePage.hidden) return;
        activePage.classList.add("is-animating");
        activePage.classList.remove("is-entering");
        detailEnterTimer = setTimeout(() => {
          detailEnterTimer = 0;
          activePage.classList.remove("is-animating");
        }, 230);
      });
    }
  }
  const restoreY = detail === null ? settingsHomeScroll : 0;
  if (landscapeMedia.matches) el("settings-sheet").scrollTop = restoreY;
  else window.scrollTo(0, restoreY);
  if (task.open) dismissTask();
  if (detail !== "3") {
    proToolsCtrl?.closeToolSheet?.();
    labCtrl?.stopLabTools?.(true);
    labCtrl?.clearInspectResult?.();
    proToolsCtrl?.stopProTools?.(true);
    proToolsCtrl?.clearTransitQueryUi?.();
  }
  if (detail === "3") {
    stopWriteAndScanBeforeTools();
    if (!opts.keepAdvTab) {
      proToolsCtrl?.switchAdvTab?.("query");
    }
    proToolsCtrl?.refreshHceDebugUi?.();
  }

  if (returningFromDrawer && landscapeMedia.matches) {
    setSettingsSheetOpen(false);
  } else if (returningToTab && !landscapeMedia.matches) {
    const savedY = detailReturnScrollY;
    detailReturnScrollY = 0;
    selectTab(returningToTab, false);
    if (savedY > 0) requestAnimationFrame(() => window.scrollTo(0, savedY));
  }
  syncBackInterceptor();
}
el("detail-back").onclick = () => openDetail(null);
document.querySelectorAll("[data-detail]").forEach(btn => btn.onclick = () => openDetail(btn));

const SETTINGS_KEY = "nfcvault-settings-v1";
let userSettings = {
  density: "normal",
  sortMode: "manual",
  globalHideInfo: true,
  privacyDefaultV2: false,
  autoRead: false,
  autoWrite: false,
  keepAwake: true,
  haptic: true,
  rememberTemplateDraft: false,
  autoProbeRoot: true,
};
let inlineCardId = "";
let rootProbedOnce = false;
let rootAvailable = false;
let transitFormFilled = false;
let rootProbing = false;
function triggerRootProbe(silent = false) {
  if (rootProbing || !bridge?.probeRootAsync) return;
  rootProbing = true;
  if (!silent) el("root-state").textContent = "检测中…";
  const btn = el("root-refresh");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "检测中…";
  }
  try {
    bridge.probeRootAsync();
  } catch {
    rootProbing = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = "检测 Root";
    }
  }
}

// Physical Write State
let selectedWriteSourceId = ""; // "__scanned__" | card.id
let writeSessionCount = 0;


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
function syncPageScrollLock() {
  // Fullscreen stage (#focus-stage) is full-viewport fixed + touch-action:none + touchmove-guarded,
  // so NEVER mutate body position:fixed on focus open/close (eliminates Frame-0 full-page reflow & scroll jump!).
  const hasOverlay = Boolean(
    selectSheetOpen ||
    disclaimerOpen ||
    cardMenuOpen ||
    bgEditorOpen ||
    proToolsCtrl?.isToolSheetOpen?.() ||
    panel.open ||
    task.open ||
    editSheetOpen ||
    (landscapeMedia.matches && settingsSheetOpen)
  );
  if (hasOverlay === isPageScrollLocked) return;
  if (hasOverlay) {
    lockedScrollY = window.scrollY || document.documentElement.scrollTop || 0;
    isPageScrollLocked = true;
    document.documentElement.classList.add("is-scroll-locked");
    document.body.classList.add("is-scroll-locked");
    document.body.style.top = `-${lockedScrollY}px`;
  } else {
    isPageScrollLocked = false;
    document.documentElement.classList.remove("is-scroll-locked");
    document.body.classList.remove("is-scroll-locked");
    document.body.style.top = "";
    window.scrollTo(0, lockedScrollY);
  }
}

document.addEventListener("touchmove", (e) => {
  if (focusCardId) {
    e.preventDefault();
    return;
  }
  if (!isPageScrollLocked) return;
  let node = e.target;
  while (node && node !== document.body && node !== document.documentElement) {
    if (node instanceof Element) {
      const style = window.getComputedStyle(node);
      const oy = style.overflowY;
      const ox = style.overflowX;
      if ((oy === "auto" || oy === "scroll") && node.scrollHeight > node.clientHeight + 1) {
        return;
      }
      if ((ox === "auto" || ox === "scroll") && node.scrollWidth > node.clientWidth + 1) {
        return;
      }
    }
    node = node.parentNode;
  }
  e.preventDefault();
}, { passive: false });

function syncBackInterceptor() {
  syncPageScrollLock();
  const inSubTab = !landscapeMedia.matches && currentTab !== "cards";
  const shouldIntercept = selectSheetOpen || disclaimerOpen || cardMenuOpen || bgEditorOpen || Boolean(proToolsCtrl?.isToolSheetOpen?.()) || panel.open || task.open || editSheetOpen || settingsSheetOpen || detail !== null || Boolean(focusCardId) || inSubTab;
  try {
    bridge?.setBackInterceptEnabled?.(shouldIntercept);
  } catch (err) { logError("app", err); }
}

function handleNativeBack() {
  if (selectSheetOpen) { closeSelectSheet(); return; }
  if (disclaimerOpen) { if (!disclaimerMandatory) closeDisclaimerModal(); return; }
  if (task.open) return dismissTask();
  if (cardMenuOpen) return closeCardMenu();
  if (bgEditorOpen) return closeBgEditor(true);
  if (proToolsCtrl?.isToolSheetOpen?.()) return proToolsCtrl.closeToolSheet();
  if (panel.open) return closePanel();
  if (detail !== null && (settingsSheetOpen || currentTab === "settings")) return openDetail(null);
  if (editSheetOpen) {
    closeEditSheet(false);
    return;
  }
  if (settingsSheetOpen) {
    setSettingsSheetOpen(false);
    return;
  }
  if (focusCardId) {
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
const appearance = setupAppearance({
  onEffectiveChange(mode, isDark, bgHex) {
    try { bridge?.onThemeChanged?.(mode, isDark, bgHex || ""); } catch (err) { logError("app", err); }
  },
  onHaptic() {},
});
const themeButtons = [...document.querySelectorAll(".theme-btn")];

function applyTheme(mode, persist = true) {
  const valid = mode === "light" || mode === "dark" ? mode : "auto";
  rootEl.setAttribute("data-theme", valid);
  appearance.refresh();
  for (const btn of themeButtons) {
    btn.setAttribute("aria-pressed", String(btn.dataset.themeValue === valid));
  }
  if (persist) {
    try { localStorage.setItem(THEME_KEY, valid); } catch (err) { logError("app", err); }
  }
}

let initTheme = "auto";
try { initTheme = localStorage.getItem(THEME_KEY) || "auto"; } catch (err) { logError("app", err); }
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

function showToast(msg, error = false) {
  if (error && msg) console.warn("[NFCVault:notice]", msg);
}

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) userSettings = { ...userSettings, ...JSON.parse(raw) };
    if (!userSettings.privacyDefaultV2) {
      userSettings.globalHideInfo = true;
      userSettings.privacyDefaultV2 = true;
      saveSettings();
    }
  } catch (err) { logError("app", err); }
}

function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(userSettings)); } catch (err) { logError("app", err); }
}

function emitHaptic(heavy = false) {
  if (!userSettings.haptic) return;
  try { bridge?.triggerHaptic?.(Boolean(heavy)); } catch (err) { logError("app", err); }
}

function syncWalletBadges() {
  const transitioningCards = [];
  const seen = new Set();
  const addTrans = (id, mode) => {
    if (id && !seen.has(id)) {
      seen.add(id);
      transitioningCards.push({ id, mode });
    }
  };
  if (transition) {
    const primaryId = transition.animCardId || transition.targetCardId || "";
    if (primaryId) {
      const primaryMode = transition.isRestore
        ? "restoring"
        : (desiredEmulation.mode === "root" && desiredEmulation.cardId === primaryId ? "starting" : "restoring");
      addTrans(primaryId, primaryMode);
    }
    if (desiredEmulation.mode !== "off" && desiredEmulation.cardId) {
      addTrans(desiredEmulation.cardId, "starting");
    }
  }
  syncWalletEmulationBadges(cards, {
    inlineCardId,
    focusCardId,
    transitioningCards,
  });
}

const densityButtons = [...document.querySelectorAll(".density-btn")];
const sortButtons = [...document.querySelectorAll(".sort-btn")];

function getDisplayCards() {
  const mode = userSettings.sortMode || "manual";
  const q = walletSearchQuery.trim().toLowerCase();
  const f = walletFilterMode || "all";
  const arr = cards.filter((c) => {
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

function recordCardUsage(cardId) {
  if (!cardId || cardsReadOnly) return;
  if (!cards.some((c) => c.id === cardId)) return;
  commitCards(
    (draft) => {
      const target = draft.find((c) => c.id === cardId);
      if (target) {
        target.useCount = (Number(target.useCount) || 0) + 1;
        target.lastUsedAt = Date.now();
      }
      return draft;
    },
    { silent: true, skipAutoSync: true }
  );
}

function applySettings() {
  const validDensity = ["compact", "normal", "relaxed"].includes(userSettings.density)
    ? userSettings.density : "normal";
  rootEl.setAttribute("data-density", validDensity);
  for (const btn of densityButtons) {
    btn.setAttribute("aria-pressed", String(btn.dataset.density === validDensity));
  }
  const validSort = ["manual", "frequent", "recent"].includes(userSettings.sortMode) ? userSettings.sortMode : "manual";
  for (const btn of sortButtons) {
    btn.setAttribute("aria-pressed", String(btn.dataset.sort === validSort));
  }
  if (typeof bridge?.getHapticPreference === "function") {
    try {
      const pref = bridge.getHapticPreference();
      if (pref === 0 || pref === 1) userSettings.haptic = pref === 1;
    } catch (err) { logError("app", err); }
  }
  syncGlobalPrivacyUi();
  el("setting-auto-read").checked = Boolean(userSettings.autoRead);
  if (el("setting-auto-write")) el("setting-auto-write").checked = Boolean(userSettings.autoWrite);
  el("setting-keep-awake").checked = Boolean(userSettings.keepAwake);
  el("setting-haptic").checked = Boolean(userSettings.haptic);
  if (el("setting-remember-draft")) el("setting-remember-draft").checked = Boolean(userSettings.rememberTemplateDraft);
  el("setting-auto-root").checked = userSettings.autoProbeRoot !== false;
  try { bridge?.setHapticEnabled?.(Boolean(userSettings.haptic)); } catch (err) { logError("app", err); }
  try { bridge?.setKeepScreenOn?.(Boolean(focusCardId && userSettings.keepAwake)); } catch (err) { logError("app", err); }
}

loadSettings();
applySettings();

for (const btn of densityButtons) {
  btn.addEventListener("click", () => {
    userSettings.density = btn.dataset.density;
    saveSettings();
    applySettings();
  });
}

for (const btn of sortButtons) {
  btn.addEventListener("click", () => {
    userSettings.sortMode = btn.dataset.sort;
    saveSettings();
    applySettings();
    renderWallet();
    emitHaptic(false);
  });
}

function isGlobalInfoHidden() {
  return Boolean(userSettings.globalHideInfo);
}

function syncGlobalPrivacyUi() {
  const hidden = isGlobalInfoHidden();
  const revealed = !hidden;
  rootEl.classList.toggle("is-privacy-hidden", hidden);
  for (const btnId of ["wallet-privacy-btn", "focus-privacy-btn"]) {
    const btn = el(btnId);
    if (!btn) continue;
    btn.setAttribute("aria-pressed", String(revealed));
    btn.setAttribute("aria-label", hidden ? "显示所有卡片信息" : "隐藏所有卡片信息");
    btn.classList.toggle("is-active", revealed);
    const onIco = btn.querySelector(".eye-icon-on");
    const offIco = btn.querySelector(".eye-icon-off");
    if (onIco) onIco.toggleAttribute("hidden", hidden);
    if (offIco) offIco.toggleAttribute("hidden", !hidden);
  }
}

function popButtonIcon(btn) {
  if (!btn) return;
  btn.classList.remove("is-popping");
  void btn.offsetWidth;
  btn.classList.add("is-popping");
  setTimeout(() => btn.classList.remove("is-popping"), 220);
}

function toggleGlobalPrivacy(triggerBtn = null) {
  userSettings.globalHideInfo = !Boolean(userSettings.globalHideInfo);
  saveSettings();
  syncGlobalPrivacyUi();
  popButtonIcon(triggerBtn || el("wallet-privacy-btn"));
  triggerBtn?.blur?.();
  emitHaptic(false);
  // Zero DOM rebuild on wallet & fullscreen — pure CSS transitions opacity smoothly at 120fps!
  renderWriteSources();
}

el("wallet-privacy-btn")?.addEventListener("click", (e) => toggleGlobalPrivacy(e.currentTarget));
el("focus-privacy-btn")?.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleGlobalPrivacy(e.currentTarget);
});

el("setting-auto-read").addEventListener("change", (e) => {
  userSettings.autoRead = e.target.checked;
  saveSettings();
});

el("setting-auto-write")?.addEventListener("change", (e) => {
  userSettings.autoWrite = e.target.checked;
  saveSettings();
});

el("setting-keep-awake").addEventListener("change", (e) => {
  userSettings.keepAwake = e.target.checked;
  saveSettings();
  try { bridge?.setKeepScreenOn?.(Boolean(focusCardId && userSettings.keepAwake)); } catch (err) { logError("app", err); }
});

el("setting-remember-draft")?.addEventListener("change", (e) => {
  userSettings.rememberTemplateDraft = e.target.checked;
  saveSettings();
  showToast(e.target.checked ? "已开启记住模板上次填写内容" : "保存后将自动清空模板表单");
});
el("setting-haptic").addEventListener("change", (e) => {
  userSettings.haptic = e.target.checked;
  saveSettings();
  try { bridge?.setHapticEnabled?.(userSettings.haptic); } catch (err) { logError("app", err); }
});

el("setting-auto-root").addEventListener("change", (e) => {
  userSettings.autoProbeRoot = e.target.checked;
  saveSettings();
  if (userSettings.autoProbeRoot && !rootProbedOnce) triggerRootProbe(false);
});

el("setting-open-nfc").addEventListener("click", () => bridge?.openNfcSettings());

// ---------------------------------------------------------------------------
// 3. Four tabs & Landscape Split Switch
// ---------------------------------------------------------------------------
const dockButtons = [...document.querySelectorAll(".dock-btn")];
const splitButtons = [...document.querySelectorAll(".seg-btn")];
const tabPanels = [...document.querySelectorAll(".tab-panel"), el("settings-sheet")];
el("settings-sheet").dataset.panel = "settings";
const dock = document.querySelector(".floating-dock");
const names = dockButtons.map(btn => btn.dataset.tab);
document.querySelector(".shell").append(el("settings-sheet"));
// Only direct dock interactions give feedback. Back and NFC intents stay silent.
function chooseDockTab(name) {
  emitHaptic(false);
  if (name !== currentTab) selectTab(name);
}
const walletLayouts = setupLayouts(() => {
  emitHaptic(false);
});
const motion = createMotion(dock, names, () => currentTab, chooseDockTab, walletLayouts);
const secondaryPanels = [...document.querySelectorAll(".secondary-grid > .tab-panel")];

function getFirstWritableSourceId() {
  if (draft?.ndefBase64) return draft.id;
  if (!scannedWriteDismissed && scannedData?.hasNdef && scannedData.ndefBase64) return "__scanned__";
  const firstCard = cards.find((c) => Boolean(c.ndefBase64));
  return firstCard ? firstCard.id : "";
}

function ensureWriteSourceSelected() {
  if (selectedWriteSourceId && resolveWritePayload(selectedWriteSourceId)) {
    return selectedWriteSourceId;
  }
  const fallback = getFirstWritableSourceId();
  selectedWriteSourceId = fallback;
  return fallback;
}

function normalizeTargetTagSnapshot(raw) {
  if (!raw || typeof raw !== "object") return null;
  const uid = String(raw.uid || "").trim();
  if (!uid) return null;
  const snap = { uid };
  const maxSize = Number(raw.maxSize) || 0;
  if (maxSize > 0) snap.maxSize = maxSize;
  if (typeof raw.writable === "boolean") snap.writable = raw.writable;
  return snap;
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
  selectedWriteSourceId = cardId;
  pendingStickerSync = { cardId, expectedTag: snap };
  if (landscapeMedia.matches) selectSplitTab("write", true, true);
  else selectTab("write", true, true);
  return true;
}

function maybeAutoArmWrite(forceArm = false) {
  if (!forceArm && !userSettings.autoWrite) return;
  if (!hwState.nfcEnabled) return;
  if (!forceArm && hwState.activeHceId) return;

  if (pendingStickerSync && (!selectedWriteSourceId || pendingStickerSync.cardId === selectedWriteSourceId)) {
    const { cardId, expectedTag } = pendingStickerSync;
    const data = resolveWritePayload(cardId);
    if (!data?.ndefBase64 || !expectedTag?.uid) {
      pendingStickerSync = null;
      showToast("指定贴纸同步参数无效，已中止写入", true);
      return;
    }
    selectedWriteSourceId = cardId;
    if (hwState.writeMode || writeSessionCtrl.isLocked()) {
      if (forceArm) {
        bridge?.stopWriteMode?.();
        writeSessionCtrl.stop();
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
  const data = resolveWritePayload(selectedWriteSourceId);
  if (!data?.ndefBase64) return;
  if (hwState.writeMode || writeSessionCtrl.isLocked()) {
    if (forceArm) {
      bridge?.stopWriteMode?.();
      writeSessionCtrl.stop();
      beginWrite("batch", data.ndefBase64, {
        sourceId: selectedWriteSourceId,
        label: data.label,
      });
    }
    return;
  }
  beginWrite("batch", data.ndefBase64, {
    sourceId: selectedWriteSourceId,
    label: data.label,
  });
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
    renderWriteSources();
    if (armHardware || forceArmWrite) {
      bridge?.setScanMode(false);
      maybeAutoArmWrite(forceArmWrite);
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

function selectTab(name, armHardware = true, forceArmWrite = false) {
  if (!names.includes(name)) return;
  const old = currentTab;
  if (old === "settings" && detail !== null) openDetail(null, { skipReturn: true });
  const finish = motion.begin(old, name, tabPanels, landscapeMedia.matches);
  currentTab = name;
  rootEl.dataset.page = name;
  motion.move(names.indexOf(name));
  if (!landscapeMedia.matches) {
    el("settings-sheet").setAttribute("aria-hidden", String(name !== "settings"));
  }
  for (const btn of dockButtons) {
    const active = btn.dataset.tab === currentTab;
    btn.classList.toggle("is-active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  }
  for (const p of tabPanels) {
    p.classList.toggle("is-active", p.dataset.panel === currentTab);
  }

  finish();
  if (currentTab === "settings") {
    setTimeout(() => prewarmThemeDetailOnce(), 90);
  }
  syncBackInterceptor();
  if (!armHardware) return;
  if (currentTab === "read") {
    selectSplitTab("read", false);
    bridge?.setScanMode(Boolean(userSettings.autoRead));
  } else if (currentTab === "write") {
    selectSplitTab("write", false);
    bridge?.setScanMode(false);
    maybeAutoArmWrite(forceArmWrite);
  } else {
    // Leave scanning and writing when navigating to cards or settings.
    if (!landscapeMedia.matches) {
      bridge?.stopWriteMode();
      bridge?.setScanMode(false);
    }
  }
}

for (const btn of dockButtons) {
  btn.addEventListener("click", () => chooseDockTab(btn.dataset.tab));
}
for (const btn of splitButtons) {
  btn.addEventListener("click", () => selectSplitTab(btn.dataset.splitTab, true));
}
el("add-card")?.addEventListener("click", () => {
  selectTab("read");
  window.scrollTo(0, 0);
});
function syncLayout() {
  motion.reset();
  if (settingsSheetOpen) setSettingsSheetOpen(false);
  if (landscapeMedia.matches && currentTab === "settings") selectTab("cards");
  if (!landscapeMedia.matches) {
    el("settings-sheet").setAttribute("aria-hidden", String(currentTab !== "settings"));
    if ((hwState.writeMode || hwState.scanMode) && currentTab !== splitTab) {
      // Rotation only changes presentation. Keep a manually armed reader intact.
      selectTab(splitTab, false);
    }
  }
  syncBackInterceptor();
}
landscapeMedia.addEventListener("change", syncLayout);
el("empty-go-scan").addEventListener("click", () => selectTab("read"));

// ---------------------------------------------------------------------------
// 4. Persistence & Helpers
// ---------------------------------------------------------------------------
function loadCards() {
  let raw = null;
  try {
    if (typeof bridge?.getCardsJson === "function") {
      raw = bridge.getCardsJson();
    } else if (typeof localStorage !== "undefined") {
      raw = localStorage.getItem("nfcvault-cards");
    }
  } catch (err) {
    logError("loadCards.read", err);
    raw = "__NFCVAULT_READ_ERROR__";
  }

  const hasNativeBridge = typeof bridge?.getCardsJson === "function";
  const parsed = parseStoredCardsJson(raw, { allowMissing: !hasNativeBridge });
  if (!parsed.ok) {
    cardsReadOnly = true;
    cardsCorruptRaw = parsed.rawBackup;
    cardsReadOnlyReason = parsed.error || "卡库 JSON 解析失败";
    cards = [];
    syncCtrl?.cancelAutoWebDavUpload?.();
    logError("loadCards.corrupt", cardsReadOnlyReason);
    showToast("卡库数据读取异常，已进入只读保护并停止写入", true);
    return;
  }

  cardsReadOnly = false;
  cardsCorruptRaw = "";
  cardsReadOnlyReason = "";
  cards = parsed.cards;
  let repaired = false;
  for (const c of cards) {
    if (repairCardPayloadFromNdef(c)) repaired = true;
  }
  if (repaired && !cardsReadOnly) saveCards();
}

function saveCards() {
  if (cardsReadOnly) return false;
  return persistCardsRaw(cards, bridge);
}

function commitCards(
  mutate,
  {
    candidateImagesToClean = [],
    errorMsg = "保存失败，已回滚修改，请检查存储空间",
    silent = false,
    skipAutoSync = false,
  } = {}
) {
  if (cardsReadOnly) {
    if (!silent) showToast("卡库数据读取异常，已进入只读保护并禁止写入", true);
    return false;
  }
  const res = commitCardsTransaction({
    currentCards: cards,
    mutate,
    persistFn: (next) => persistCardsRaw(next, bridge),
    deleteImageFn: (file) => bridge?.deleteCardImage?.(file),
    candidateImagesToClean,
  });
  cards = res.cards;
  if (!res.ok) {
    if (!silent) showToast(errorMsg, true);
    return false;
  }
  if (!skipAutoSync) {
    syncCtrl?.scheduleAutoWebDavUpload?.();
  }
  return true;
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
    case "bluetooth": return "蓝牙";
    case "vcard": return "名片";
    case "multi": return "复合";
    case "auto": return "任务";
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

function bindStackCardGestures(cardEl, cardIndex, card, visibleCards = cards) {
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
  let slots = [];
  let targetIndex = cardIndex;

  const clearTimer = () => {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
  };

  const beginDrag = (e) => {
    if (cards.length < 2) return;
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

    const nextIdx = computeNearestSlotIndex(slots, cardIndex, dx, dy);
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
    if (stackEl) stackEl.classList.remove("is-dragging-active");
    cardEl.classList.remove("is-dragging");
    for (const sib of siblingEls) sib.style.transform = "";
    if (commit && targetIndex !== cardIndex) {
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
      const canReorder = (userSettings.sortMode || "manual") === "manual" && visibleCards.length >= 2;
      if (movedEnough && canReorder) {
        closeCardMenu();
        e.preventDefault();
        beginDrag(e);
        updateDrag(e);
      }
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
    if (armed) { armed = false; return; }

    if (!cancelledByScroll) {
      if (focusCardId === card.id) {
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
    else if (armed) closeCardMenu();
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

// ---------------------------------------------------------------------------
// 6. Emulation Engine (Inline Quick-Toggle + Fullscreen Focus Stage)
// ---------------------------------------------------------------------------
let focusOpenedAt = 0;
let transition = null;
// Decoupled target-state convergence: UI interactions NEVER block on Root HAL restarts.
let desiredEmulation = { mode: "off", cardId: "" }; // mode: "off" | "hce" | "root"
let emulationIntentDirty = false;
let focusAutoEmulate = false;
let rootSwipeSettleTimer = 0;

function clearPendingRootSwipe() {
  if (rootSwipeSettleTimer) {
    clearTimeout(rootSwipeSettleTimer);
    rootSwipeSettleTimer = 0;
  }
}

function getDesiredCard() {
  return desiredEmulation.cardId ? (cards.find((c) => c.id === desiredEmulation.cardId) || null) : null;
}

function hasHardwareRootActive() {
  return Boolean(hwState.activeRootCardId || hwState.activeRootUid);
}

function syncDesiredFromHardware() {
  emulationIntentDirty = false;
  if (hwState.activeRootCardId) {
    desiredEmulation = { mode: "root", cardId: hwState.activeRootCardId };
  } else if (hwState.activeHceId) {
    desiredEmulation = { mode: "hce", cardId: hwState.activeHceId };
  } else {
    desiredEmulation = { mode: "off", cardId: "" };
  }
}

function isTransitionAlignedWithDesired(op, desired = desiredEmulation) {
  if (!op || !desired) return true;
  if (op.isRestore) {
    return desired.mode === "off" || desired.mode === "hce";
  }
  return desired.mode === "root" && desired.cardId === op.targetCardId;
}

function setDesiredEmulation(mode, cardId = "") {
  const nextMode = mode === "root" || mode === "hce" ? mode : "off";
  const nextCardId = nextMode === "off" ? "" : String(cardId || "");
  desiredEmulation = { mode: nextMode, cardId: nextCardId };
  emulationIntentDirty = true;
  if (transition) {
    const dCard = getDesiredCard();
    transition.pendingHceCard = (transition.isRestore && nextMode === "hce" && dCard?.ndefBase64) ? dCard : null;
    if (!transition.result) {
      transition.label = transition.isRestore
        ? (transition.pendingHceCard ? "正在切换卡片…" : "正在还原 NFC…")
        : (nextMode === "root" && nextCardId === transition.targetCardId ? "正在开启 Root 模拟…" : "正在切换卡片…");
    }
  }
  paintAdapter();
  syncWalletBadges();
  if (focusCardId) renderFocusStage();
}

function paintAdapter() {
  const on = hwState.nfcSupported && hwState.nfcEnabled;
  el("nfc-dot").dataset.on = String(!!on && !transition);
  el("nfc-label").textContent = transition ? transition.label :
    !hwState.nfcSupported ? "无 NFC" : on ? "NFC 就绪" : "NFC 关闭";
  el("nfc-off-banner").hidden = !!on || !!transition;
  syncWalletBadges();
  if (focusCardId) renderFocusStage();
}

function reconcileEmulation(restoreHintCardId = "") {
  clearPendingRootSwipe();
  const dMode = desiredEmulation.mode;
  const dCard = getDesiredCard();

  if (transition) {
    // Stop lingering HCE immediately if user no longer desires HCE, while letting Root op finish safely
    if (dMode !== "hce" && hwState.activeHceId) {
      try { bridge?.stopHceEmulation?.(); } catch (err) { logError("app.reconcileStopHce", err); }
      hwState.activeHceId = "";
    }
    paintAdapter();
    syncWalletBadges();
    if (focusCardId) renderFocusStage();
    return true;
  }

  const curRootId = hwState.activeRootCardId || "";
  const rootActive = hasHardwareRootActive();

  if (dMode === "off") {
    if (hwState.activeHceId) {
      try { bridge?.stopHceEmulation?.(); } catch (err) { logError("app.reconcileStopHce", err); }
      hwState.activeHceId = "";
    }
    if (rootActive) {
      return changeUid(null, curRootId || restoreHintCardId);
    }
    emulationIntentDirty = false;
    syncWalletBadges();
    if (focusCardId) renderFocusStage();
    return true;
  }

  if (dMode === "hce") {
    if (!dCard || !dCard.ndefBase64) {
      desiredEmulation = { mode: "off", cardId: "" };
      return reconcileEmulation(restoreHintCardId);
    }
    if (rootActive) {
      if (hwState.activeHceId) {
        try { bridge?.stopHceEmulation?.(); } catch (err) { logError("app.reconcileStopHce", err); }
        hwState.activeHceId = "";
      }
      return changeUid(null, curRootId || restoreHintCardId, dCard);
    }
    if (hwState.activeHceId !== dCard.id) {
      hwState.activeHceId = dCard.id;
      try { bridge?.activateHceCard(dCard.id, dCard.name || "NFC 贴纸", dCard.ndefBase64); } catch (err) { logError("app.reconcileStartHce", err); }
    }
    emulationIntentDirty = false;
    syncWalletBadges();
    if (focusCardId) renderFocusStage();
    return true;
  }

  if (dMode === "root") {
    if (!dCard || !dCard.uid) {
      desiredEmulation = { mode: "off", cardId: "" };
      return reconcileEmulation(restoreHintCardId);
    }
    if (hwState.activeHceId) {
      try { bridge?.stopHceEmulation?.(); } catch (err) { logError("app.reconcileStopHce", err); }
      hwState.activeHceId = "";
    }
    if (curRootId === dCard.id && rootActive) {
      emulationIntentDirty = false;
      syncWalletBadges();
      if (focusCardId) renderFocusStage();
      return true;
    }
    if (!hwState.nfcEnabled) {
      showToast("请先开启系统 NFC", true);
      syncDesiredFromHardware();
      syncWalletBadges();
      if (focusCardId) renderFocusStage();
      return false;
    }
    if (rootProbedOnce && !rootAvailable) {
      showToast("未检测到 Root 权限，无法开启卡号模拟", true);
      syncDesiredFromHardware();
      syncWalletBadges();
      if (focusCardId) renderFocusStage();
      return false;
    }
    return changeUid(dCard);
  }
  return true;
}

// A completed command and an enabled adapter are separate signals.
function settleTransition(timeout = false) {
  if (!transition) return;
  const op = transition;
  const result = op.result;
  if (!timeout && (!result || (result.ok && !hwState.nfcEnabled))) return;
  clearTimeout(op.timer);
  transition = null;
  const rawMsg = timeout ? "NFC 状态确认超时，请检查系统开关" :
    result.message || (result.ok ? "操作完成" : "操作失败");
  const isErr = timeout || !result.ok;

  if (!isErr) {
    if (op.isRestore) {
      hwState.activeRootCardId = "";
      hwState.activeRootUid = "";
      if (inlineCardId === op.animCardId) inlineCardId = "";
    } else if (op.targetCardId) {
      hwState.activeRootCardId = op.targetCardId;
      if (result?.uid || op.targetUid) {
        hwState.activeRootUid = result?.uid || op.targetUid;
      }
      rootAvailable = true;
    }
  } else {
    if (op.targetCardId && inlineCardId === op.targetCardId) inlineCardId = "";
    if (desiredEmulation.cardId && inlineCardId === desiredEmulation.cardId) inlineCardId = "";
    syncDesiredFromHardware();
  }

  const aligned = !isErr && isTransitionAlignedWithDesired(op, desiredEmulation);
  if (!isErr && !aligned) {
    // Intermediate Root step was superseded by newer user intent: converge silently without stale toast!
    const prevAnimId = op.targetCardId || op.animCardId || "";
    reconcileEmulation(prevAnimId);
    paintAdapter();
    syncWalletBadges();
    if (focusCardId) renderFocusStage();
    setRootStatus(rawMsg, false);
    return;
  }

  if (!isErr && op.isRestore && desiredEmulation.mode === "hce") {
    reconcileEmulation();
  } else if (!isErr) {
    emulationIntentDirty = false;
  }

  paintAdapter();
  syncWalletBadges();
  if (focusCardId) renderFocusStage();
  setRootStatus(rawMsg, isErr);
  if (isErr) {
    const logEl = el("root-log");
    const stamp = new Date().toLocaleTimeString();
    const detail = [result?.log, rawMsg].filter(Boolean).join("\n");
    if (logEl && detail) logEl.textContent = `[${stamp}] ${detail}`;
    const shortLine = rawMsg.split(/\r?\n/)[0].trim();
    const toastMsg = shortLine.length > 26
      ? "Root 操作失败，详细日志见 NFC 工具"
      : `${shortLine}（日志见 NFC 工具）`;
    showToast(toastMsg, true);
  }
}

function changeUid(card = null, restoreCardId = "", pendingHceCard = null) {
  if (transition) return false;
  if (!hwState.nfcEnabled) { showToast("请先开启系统 NFC", true); return false; }
  if (card && hwState.activeHceId) {
    try { bridge?.stopHceEmulation?.(); } catch (err) { logError("app.stopHceBeforeRoot", err); }
    hwState.activeHceId = "";
  }
  const op = {
    label: card ? "正在开启 Root 模拟…" : (pendingHceCard ? "正在切换卡片…" : "正在还原 NFC…"),
    targetCardId: card ? card.id : "",
    targetUid: card ? (card.uid || "") : "",
    animCardId: card ? card.id : (restoreCardId || hwState.activeRootCardId || ""),
    pendingHceCard: !card && pendingHceCard?.ndefBase64 ? pendingHceCard : null,
    isRestore: !card,
  };
  transition = op;
  op.timer = setTimeout(() => { if (transition === op) settleTransition(true); }, 20000);
  paintAdapter();
  syncWalletBadges();
  if (focusCardId) renderFocusStage();
  try {
    if (card) {
      if (typeof bridge.applyRootUidFullAsync === "function") {
        bridge.applyRootUidFullAsync(card.id, card.uid, card.sak || "", card.atqa || "", card.ats || "");
      } else {
        bridge.applyRootUidAsync(card.id, card.uid, card.sak || "");
      }
    } else {
      bridge.restoreRootUidAsync();
    }
    return true;
  } catch {
    op.result = { ok: false, message: "无法启动操作" };
    settleTransition();
    return false;
  }
}

function stopEmulationOnly(withHaptic = false, restoreHintCardId = "") {
  hwState.lastApduStatus = "";
  inlineCardId = "";
  setDesiredEmulation("off");
  reconcileEmulation(restoreHintCardId);
  if (withHaptic) emitHaptic(false);
}

function toggleInlineEmulation(card) {
  if (!card) return;
  const isDesiredThis = desiredEmulation.mode !== "off" && desiredEmulation.cardId === card.id;
  const isSettledActive = !transition && (card.id === hwState.activeHceId || card.id === hwState.activeRootCardId);
  if (isDesiredThis || isSettledActive) {
    stopEmulationOnly(true, card.id);
    return;
  }
  hwState.lastApduStatus = "";
  if (card.ndefBase64) {
    inlineCardId = card.id;
    emitHaptic(false);
    setDesiredEmulation("hce", card.id);
    reconcileEmulation();
  } else if (card.uid) {
    if (!hwState.nfcEnabled && !transition) return showToast("请先开启系统 NFC", true);
    if (rootProbedOnce && !rootAvailable) return showToast("未检测到 Root 权限，无法开启卡号模拟", true);
    inlineCardId = card.id;
    emitHaptic(false);
    setDesiredEmulation("root", card.id);
    if (!reconcileEmulation()) {
      inlineCardId = "";
      syncWalletBadges();
    }
  } else {
    openEditSheet(card.id);
  }
}

function cancelFocusAnimations() {
  focusSwitchToken += 1;
  if (focusSwitchAnim) {
    try { focusSwitchAnim.cancel(); } catch (err) { logError("app", err); }
    focusSwitchAnim = null;
  }
  if (focusOpenRenderTimer) {
    clearTimeout(focusOpenRenderTimer);
    focusOpenRenderTimer = null;
  }
  if (focusSpringTimer) {
    clearTimeout(focusSpringTimer);
    focusSpringTimer = null;
  }
  const fc = el("focus-card");
  if (fc) {
    fc.classList.remove("is-pressing");
    fc.style.transition = "";
  }
}

function startEmulatingCard(card) {
  if (!card) return;
  clearPendingRootSwipe();
  cancelFocusAnimations();
  hwState.lastApduStatus = "";

  if (!card.ndefBase64 && !card.uid) {
    focusCardId = null;
    openEditSheet(card.id);
    return;
  }

  // Switching from Card A (inline) -> Card B (fullscreen) clears Card A's inline ownership
  if (inlineCardId && inlineCardId !== card.id) {
    inlineCardId = "";
  }
  const token = ++focusSessionToken;
  focusCardId = card.id;

  // Option 1: tapping a card into fullscreen auto-targets emulation (HCE or Root), always interruptible!
  if (card.ndefBase64) {
    focusAutoEmulate = true;
    desiredEmulation = { mode: "hce", cardId: card.id };
    emulationIntentDirty = true;
  } else if (card.uid && (hwState.nfcEnabled || transition) && (!rootProbedOnce || rootAvailable)) {
    focusAutoEmulate = true;
    desiredEmulation = { mode: "root", cardId: card.id };
    emulationIntentDirty = true;
  } else {
    focusAutoEmulate = false;
    desiredEmulation = { mode: "off", cardId: "" };
    emulationIntentDirty = true;
  }

  focusOpenedAt = Date.now();
  el("focus-tap-badge").classList.remove("is-visible");
  el("focus-beacon").classList.remove("is-tapped");
  renderFocusStage();
  el("focus-stage").classList.add("is-open");
  el("focus-stage").setAttribute("aria-hidden", "false");
  rootEl.classList.add("is-focus-open");
  motion.focus(focusCardId, true);

  // Defer synchronous Android WebView IPC bridge calls by 1 frame so GPU animation starts with 0ms stall!
  requestAnimationFrame(() => {
    if (token !== focusSessionToken || focusCardId !== card.id) return;
    emitHaptic(false);
    reconcileEmulation();
    try { bridge?.setKeepScreenOn?.(Boolean(userSettings.keepAwake)); } catch (err) { logError("app", err); }
    syncBackInterceptor();
    syncWalletBadges();
  });
}

function stopAllEmulationAndCloseFocus(releaseRect = null) {
  if (!focusCardId) return;
  clearPendingRootSwipe();
  cancelFocusAnimations();
  const token = ++focusSessionToken;
  const closingId = focusCardId;
  const closingCard = cards.find((c) => c.id === closingId);
  const isRootInvolved = Boolean(
    hasHardwareRootActive() ||
    transition ||
    desiredEmulation.mode === "root" ||
    (closingCard && closingCard.uid && !closingCard.ndefBase64)
  );
  const keepInline = !isRootInvolved && Boolean(closingId && closingId === inlineCardId);
  focusCardId = null;
  focusAutoEmulate = false;
  el("focus-tap-badge").classList.remove("is-visible");
  el("focus-beacon").classList.remove("is-tapped");
  el("focus-stage").classList.remove("is-open");
  el("focus-stage").setAttribute("aria-hidden", "true");
  rootEl.classList.remove("is-focus-open");
  motion.focus(closingId, false, releaseRect);

  if (!keepInline) {
    inlineCardId = "";
    setDesiredEmulation("off");
  }

  // Defer native teardown IPC by 1 frame so close flight launches immediately on the GPU compositor!
  requestAnimationFrame(() => {
    if (token !== focusSessionToken) {
      syncWalletBadges();
      return;
    }
    try { bridge?.setKeepScreenOn?.(false); } catch (err) { logError("app", err); }
    if (keepInline) {
      emitHaptic(false);
      syncWalletBadges();
    } else {
      emitHaptic(false);
      reconcileEmulation(closingId);
    }
    syncBackInterceptor();
  });
}

function renderFocusStage() {
  const card = cards.find((c) => c.id === focusCardId);
  if (!card) return;

  const focusCardEl = el("focus-card");
  const cardTheme = card.theme || "copper";
  applyCardThemeVisual(focusCardEl, cardTheme);
  const cardPat = normalizeCardPattern(card.pattern);
  focusCardEl.dataset.cardPattern = cardPat;
  const focusGlyph = el("focus-card-glyph");
  if (focusGlyph) {
    if (cardPat === "glyph" && !card.bgImage) {
      focusGlyph.src = getGlyphBitmapUrl(resolveCardGlyph(card), cardTheme, false);
      focusGlyph.hidden = false;
    } else {
      focusGlyph.removeAttribute("src");
      focusGlyph.hidden = true;
    }
  }
  el("focus-stage").dataset.activeTheme = cardTheme;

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
  applyCardBgStyle(focusCardEl, bgImg, focusCardEl.querySelector(".card-bg-scrim"), card.bgStyle, hasCustomBg);

  el("focus-card-name").textContent = card.name;
  const fullContent = card.payloadText || card.summary || "";
  const isPureUidDup = card.kind === "uid" && card.uid;
  const sumText = isPureUidDup ? "" : fullContent;
  const uidText = card.uid ? `UID ${card.uid}` : "";
  const sizeBytes = base64ByteLength(card.ndefBase64);
  const extraText = sizeBytes > 0 ? `${sizeBytes} B` : (card.sak ? `SAK ${card.sak}` : "");
  const hasBottom = Boolean(sumText || uidText || extraText);
  el("focus-card-bottom").hidden = !hasBottom;
  if (hasBottom) {
    const sumEl = el("focus-card-summary");
    sumEl.textContent = sumText;
    sumEl.hidden = !sumText;
    el("focus-card-uid").textContent = uidText;
    el("focus-card-extra").textContent = extraText;
    el("focus-card-meta-row").hidden = !uidText && !extraText;
  }
  el("focus-caption").textContent = card.name;
  const focusList = getFocusCardList();
  const dotsEl = el("focus-dots");
  if (dotsEl) {
    if (focusList.length > 1) {
      dotsEl.innerHTML = focusList.map(c => `<span class="focus-dot${c.id === card.id ? " is-current" : ""}"></span>`).join("");
    } else {
      dotsEl.innerHTML = "";
    }
  }

  const isHce = card.id === hwState.activeHceId;
  const isRoot = card.id === hwState.activeRootCardId;
  const isRootOnly = Boolean(card.uid && !card.ndefBase64);
  const noRoot = isRootOnly && rootProbedOnce && !rootAvailable;
  const isDesiredThis = desiredEmulation.mode !== "off" && desiredEmulation.cardId === card.id;
  const isPendingRootThis = Boolean(
    desiredEmulation.mode === "root" &&
    desiredEmulation.cardId === card.id &&
    hwState.activeRootCardId !== card.id
  );
  const isTransitionOnThis = Boolean(
    isPendingRootThis ||
    (transition && (
      transition.targetCardId === card.id ||
      transition.animCardId === card.id ||
      isDesiredThis
    ))
  );
  // Never light up top-right green halo inside fullscreen card (top beacon already owns active feedback)
  el("focus-card-wave")?.classList.remove("is-active");

  const beacon = el("focus-beacon");
  if (beacon) {
    let beaconState = "idle";
    let beaconLabel = "轻点开启模拟";
    if (isTransitionOnThis) {
      beaconState = "loading";
      beaconLabel = transition?.label || "正在开启 Root 模拟…";
    } else if (!hwState.nfcEnabled && !transition) {
      beaconState = "disabled";
      beaconLabel = "系统 NFC 未开启";
    } else if (!transition && (isHce || isRoot)) {
      beaconState = "active";
      beaconLabel = "模拟中，轻点停止模拟";
    } else if (noRoot) {
      beaconState = "disabled";
      beaconLabel = "需要 Root 权限才能模拟物理卡号";
    } else {
      beaconState = "idle";
      beaconLabel = isRootOnly ? "待机，轻点开启 Root 模拟" : "待机，轻点开启模拟";
    }
    beacon.dataset.state = beaconState;
    beacon.setAttribute("aria-label", beaconLabel);
    beacon.setAttribute("aria-pressed", String(beaconState === "active"));
    beacon.setAttribute("aria-busy", String(beaconState === "loading"));
    if (beaconState !== "active") beacon.classList.remove("is-tapped");
  }
}

function getFocusCardList() {
  const display = getDisplayCards();
  if (display.length > 0 && (!focusCardId || display.some((c) => c.id === focusCardId))) {
    return display;
  }
  return cards;
}

function switchFocusCard(delta) {
  const focusList = getFocusCardList();
  if (focusList.length < 2 || !focusCardId) return false;
  const curIdx = focusList.findIndex(c => c.id === focusCardId);
  if (curIdx < 0) return false;
  const nextIdx = curIdx + delta;
  if (nextIdx < 0 || nextIdx >= focusList.length) return false;
  const nextCard = focusList[nextIdx];
  if (!nextCard) return false;

  emitHaptic(false);
  const fc = el("focus-card");
  const dir = delta > 0 ? -1 : 1;

  // Switching to another card inside fullscreen clears prior inline ownership
  if (inlineCardId && inlineCardId !== nextCard.id) {
    inlineCardId = "";
  }

  // Cancel any in-flight swipe/spring animation before starting a new card switch
  const startTransform = fc.style.transform || "translate3d(0,0,0)";
  if (focusSwitchAnim) { try { focusSwitchAnim.cancel(); } catch (err) { logError("app", err); } focusSwitchAnim = null; }
  if (focusSpringTimer) { clearTimeout(focusSpringTimer); focusSpringTimer = null; }
  if (focusOpenRenderTimer) { clearTimeout(focusOpenRenderTimer); focusOpenRenderTimer = null; }
  const token = ++focusSwitchToken;

  const prevCardId = focusCardId;
  // Update target card immediately so rapid successive swipes step cleanly through cards
  focusCardId = nextCard.id;
  hwState.lastApduStatus = "";

  clearPendingRootSwipe();
  // Unified swipe rule: if manually turned off, swiping stays off for ALL cards;
  // if active, swiping auto-enables BOTH non-UID (HCE) and UID (Root) cards uniformly.
  if (!focusAutoEmulate) {
    setDesiredEmulation("off");
    reconcileEmulation(prevCardId);
  } else if (nextCard.ndefBase64) {
    setDesiredEmulation("hce", nextCard.id);
    reconcileEmulation(prevCardId);
  } else if (nextCard.uid && (hwState.nfcEnabled || transition) && (!rootProbedOnce || rootAvailable)) {
    if (hwState.activeHceId) {
      try { bridge?.stopHceEmulation?.(); } catch (err) { logError("app.swipeStopHce", err); }
      hwState.activeHceId = "";
    }
    setDesiredEmulation("root", nextCard.id);
    if (transition) {
      reconcileEmulation(prevCardId);
    } else {
      // Brief 180ms settle (shorter than card slide animation) avoids wasteful su spawn when flicking past
      rootSwipeSettleTimer = setTimeout(() => {
        rootSwipeSettleTimer = 0;
        if (focusCardId === nextCard.id && desiredEmulation.mode === "root" && desiredEmulation.cardId === nextCard.id) {
          reconcileEmulation(prevCardId);
        }
      }, 180);
    }
  } else {
    setDesiredEmulation("off");
    reconcileEmulation(prevCardId);
  }

  const outAnim = fc.animate(
    [{ transform: startTransform, opacity: 1 },
     { transform: `translate3d(${dir * 72}px,0,0)`, opacity: 0 }],
    { duration: 100, easing: "cubic-bezier(0.4, 0, 1, 1)" }
  );
  focusSwitchAnim = outAnim;
  outAnim.onfinish = () => {
    if (token !== focusSwitchToken || !focusCardId) return;
    fc.style.transition = "";
    fc.style.transform = "";
    renderFocusStage();
    syncWalletBadges();
    const flying = [...document.querySelectorAll(".wallet-card")].find(c => c.dataset.cardId === focusCardId);
    document.querySelectorAll(".wallet-card.is-flight-source").forEach(c => c.classList.remove("is-flight-source"));
    flying?.classList.add("is-flight-source");
    const inAnim = fc.animate(
      [{ transform: `translate3d(${-dir * 72}px,0,0)`, opacity: 0 },
       { transform: "translate3d(0,0,0)", opacity: 1 }],
      { duration: 190, easing: "cubic-bezier(0.2, 0, 0, 1)" }
    );
    focusSwitchAnim = inAnim;
    inAnim.onfinish = inAnim.oncancel = () => {
      if (focusSwitchAnim === inAnim) focusSwitchAnim = null;
    };
  };
  return true;
}

(() => {
  const stage = el("focus-stage");
  const fc = el("focus-card");
  let pid = null, sx = 0, sy = 0, mode = null, dx = 0, dy = 0, startedOnCard = false;

  stage.addEventListener("pointerdown", (e) => {
    if (!focusCardId) return;
    if (e.button && e.button !== 0) return;
    if (e.target.closest(".focus-topbar, button")) return;
    if (focusSpringTimer) { clearTimeout(focusSpringTimer); focusSpringTimer = null; }
    fc.style.transition = "";
    pid = e.pointerId;
    sx = e.clientX;
    sy = e.clientY;
    dx = 0; dy = 0; mode = null;
    startedOnCard = Boolean(e.target.closest("#focus-card"));
    if (startedOnCard) fc.classList.add("is-pressing");
  });

  stage.addEventListener("pointermove", (e) => {
    if (e.pointerId !== pid) return;
    dx = e.clientX - sx;
    dy = e.clientY - sy;
    if (!mode) {
      if (Math.hypot(dx, dy) < 10) return;
      fc.classList.remove("is-pressing");
      stage.setPointerCapture?.(e.pointerId);
      mode = Math.abs(dx) >= Math.abs(dy) ? "x" : "y";
      fc.style.transition = "none";
    }
    if (mode === "x") {
      const focusList = getFocusCardList();
      const curIdx = focusList.findIndex(c => c.id === focusCardId);
      const atEdge = (dx > 0 && curIdx <= 0) || (dx < 0 && curIdx >= focusList.length - 1);
      const moveX = atEdge ? dx * 0.26 : dx * 0.86;
      fc.style.transform = `translate3d(${moveX}px,0,0)`;
    } else if (mode === "y") {
      const moveY = dy > 0 ? dy * 0.72 : dy * 0.22;
      fc.style.transform = `translate3d(0,${moveY}px,0)`;
    }
  });

  const finish = (cancelled) => {
    fc.classList.remove("is-pressing");
    const curMode = mode;
    const curDx = dx, curDy = dy;
    const wasCard = startedOnCard;
    pid = null; mode = null; startedOnCard = false;
    if (!curMode && !cancelled) {
      if (wasCard || Date.now() - focusOpenedAt > 260) {
        fc.style.transition = "";
        fc.style.transform = "";
        stopAllEmulationAndCloseFocus();
      }
      return;
    }
    if (!cancelled && curMode === "x" && Math.abs(curDx) > 48) {
      const switched = switchFocusCard(curDx < 0 ? 1 : -1);
      if (switched) { fc.style.transition = ""; return; }
    }
    if (!cancelled && curMode === "y" && curDy > 72) {
      const releaseRect = fc.getBoundingClientRect();
      fc.style.transition = "";
      fc.style.transform = "";
      stopAllEmulationAndCloseFocus(releaseRect);
      return;
    }
    fc.style.transition = "transform 220ms cubic-bezier(0.2, 0, 0, 1)";
    fc.style.transform = "translate3d(0,0,0)";
    if (focusSpringTimer) clearTimeout(focusSpringTimer);
    focusSpringTimer = setTimeout(() => {
      focusSpringTimer = null;
      fc.style.transition = "";
      fc.style.transform = "";
    }, 230);
  };

  stage.addEventListener("pointerup", (e) => { if (e.pointerId === pid) finish(false); });
  stage.addEventListener("pointercancel", (e) => { if (e.pointerId === pid) finish(true); });
})();

// ---------------------------------------------------------------------------
// 7. Render Google Wallet Overlapping Card Stack
// ---------------------------------------------------------------------------
function renderWallet() {
  el("card-count").textContent = `${cards.length} 张`;
  el("empty-state").hidden = cards.length > 0 || cardsReadOnly;
  if (cardsReadOnly) {
    el("wallet-tip").hidden = false;
    el("wallet-tip").textContent = "卡库数据读取异常，已进入只读保护并停止写入与自动备份（原始数据已保留，未被覆盖）";
  } else {
    el("wallet-tip").hidden = true;
    el("wallet-tip").textContent = "";
  }
  syncWalletSearchUi();

  const stack = el("wallet-stack");
  stack.replaceChildren();

  renderWalletFilterChips();
  syncWalletSearchUi();
  const displayCards = getDisplayCards();
  displayCards.forEach((card, idx) => {
    const isHce = card.id === hwState.activeHceId;
    const isRoot = card.id === hwState.activeRootCardId;
    const hidden = isGlobalInfoHidden();
    const hasCustomBg = Boolean(card.bgImage);

    const item = document.createElement("div");
    item.className = "wallet-card" + (hasCustomBg ? " has-custom-bg" : "");
    item.setAttribute("role", "button");
    item.setAttribute("tabindex", "0");
    item.dataset.cardId = card.id;
    const rawTheme = card.theme || "copper";
    applyCardThemeVisual(item, rawTheme);
    const cardPat = normalizeCardPattern(card.pattern);
    item.dataset.cardPattern = cardPat;
    if (cardPat === "glyph" && !hasCustomBg) {
      const glyphImg = document.createElement("img");
      glyphImg.className = "card-pattern-glyph";
      glyphImg.alt = "";
      glyphImg.draggable = false;
      glyphImg.setAttribute("aria-hidden", "true");
      glyphImg.src = getGlyphBitmapUrl(resolveCardGlyph(card), rawTheme, item.classList.contains("same-tone"));
      item.append(glyphImg);
    }
    const above = stack.lastElementChild;
    if (above?.dataset.cardTheme === item.dataset.cardTheme && !above.classList.contains("same-tone")) {
      item.classList.add("same-tone");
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

    if (true) {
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
  });

  if (focusCardId) renderFocusStage();
}

// ---------------------------------------------------------------------------
// Elastic pull-down card-stack fan-out (bounded gap expansion + spring back)
(() => {
  const pane = document.querySelector(".pane-primary");
  if (!pane) return;
  let startX = 0;
  let startY = 0;
  let pulling = false;
  let lockedOut = false;
  let activeCards = [];
  let settleTimer = null;

  const clearSettle = () => {
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
  };

  const resetPull = (animate) => {
    clearSettle();
    if (!activeCards.length) { pulling = false; return; }
    const stack = el("wallet-stack");
    const isDragging = stack?.classList.contains("is-dragging-active");
    if (!isDragging) {
      for (const c of activeCards) {
        if (animate) {
          c.style.transition = "transform 420ms cubic-bezier(0.22, 1, 0.36, 1)";
          c.style.transform = "translate3d(0, 0, 0)";
        } else {
          c.style.transition = "";
          c.style.transform = "";
        }
      }
      if (animate) {
        const snapshot = activeCards;
        settleTimer = setTimeout(() => {
          settleTimer = null;
          if (el("wallet-stack")?.classList.contains("is-dragging-active")) return;
          for (const c of snapshot) {
            c.style.transition = "";
            c.style.transform = "";
          }
        }, 440);
      }
    }
    activeCards = [];
    pulling = false;
  };

  pane.addEventListener("touchstart", (e) => {
    if (rootEl.dataset.layout && rootEl.dataset.layout !== "stack") { lockedOut = true; return; }
    if (e.touches.length !== 1) { lockedOut = true; return; }
    if (focusCardId || cardMenuOpen || editSheetOpen || bgEditorOpen || settingsSheetOpen || panel.open || task.open) {
      lockedOut = true;
      return;
    }
    if (el("wallet-stack")?.classList.contains("is-dragging-active")) {
      lockedOut = true;
      return;
    }
    clearSettle();
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    pulling = false;
    lockedOut = false;
    activeCards = [];
  }, { passive: true });

  pane.addEventListener("touchmove", (e) => {
    if (lockedOut || e.touches.length !== 1) return;
    const stack = el("wallet-stack");
    if (!stack || stack.classList.contains("is-dragging-active") || stack.querySelector(".wallet-card.is-armed") || cardMenuOpen) {
      if (pulling) resetPull(false);
      lockedOut = true;
      return;
    }
    const dx = e.touches[0].clientX - startX;
    const dy = e.touches[0].clientY - startY;
    if (!pulling) {
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) { lockedOut = true; return; }
      if (dy <= 8) return;
      if (getScrollContainer().scrollTop > 1) { lockedOut = true; return; }
      activeCards = [...stack.querySelectorAll(".wallet-card")];
      if (!activeCards.length) { lockedOut = true; return; }
      pulling = true;
    }
    if (dy <= 0) {
      for (const c of activeCards) {
        c.style.transition = "none";
        c.style.transform = "translate3d(0, 0, 0)";
      }
      return;
    }
    e.preventDefault();
    const pull = Math.max(0, dy - 8);
    const ratio = 1 - Math.exp(-pull / 155);
    const baseShift = 6 * ratio;
    const perGap = 15 * ratio;
    for (let i = 0; i < activeCards.length; i++) {
      const factor = i <= 6 ? i : 6 + (i - 6) * 0.35;
      const y = baseShift + factor * perGap;
      activeCards[i].style.transition = "none";
      activeCards[i].style.transform = `translate3d(0, ${y.toFixed(1)}px, 0)`;
    }
  }, { passive: false });

  pane.addEventListener("touchend", () => {
    if (pulling) resetPull(true);
    lockedOut = false;
  }, { passive: true });

  pane.addEventListener("touchcancel", () => {
    if (pulling) resetPull(true);
    lockedOut = false;
  }, { passive: true });
})();

// 8. Physical NFC Tag Writer Controller (写入功能)
// ---------------------------------------------------------------------------
let draft = null;
let writeWritableExpanded = false;
let writeUnwritableExpanded = false;
let scannedWriteDismissed = false;

el("new-source").onclick = () => {
  if (hwState.writeMode || writeSessionCtrl.isLocked()) return;
  if (scannedData) setScanPreviewCompact(true);
  if (landscapeMedia.matches) selectSplitTab("read", false);
  else selectTab("read", false);
  setTimeout(() => {
    el("card-name")?.focus?.();
  }, 160);
};

function resolveWritePayload(sourceId) {
  if (draft && sourceId === draft.id) return {label:draft.name, size:draft.size, ndefBase64:draft.ndefBase64};
  if (sourceId === "__scanned__" && !scannedWriteDismissed && scannedData?.hasNdef && scannedData.ndefBase64) {
    const formName = (el("card-name")?.value || "").trim();
    const rawSum = isGlobalInfoHidden() ? "" : (scannedData.summary || "").trim();
    const shortSum = rawSum.length > 36 ? rawSum.slice(0, 36) + "…" : rawSum;
    return {
      ndefBase64: scannedData.ndefBase64,
      label: formName || shortSum || "临时卡片",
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
  const armed = hwState.writeMode;
  const activeSession = writeSessionCtrl.getActive();
  const resolved = resolveWritePayload(selectedWriteSourceId);
  const op = hwState.writeLabel || activeSession?.operation || "";
  const title = el("write-radar-title"), note = el("write-radar-sub");
  const radar = el("write-radar");
  const cancelSyncBtn = el("write-cancel-sync");
  const settling = writeSessionCtrl.isSettling();
  const available = Boolean(resolved) || cards.some((c) => Boolean(c.ndefBase64)) || (!scannedWriteDismissed && Boolean(scannedData?.hasNdef));
  const canToggle = armed || (!settling && Boolean(resolved) && hwState.nfcEnabled);

  if (radar) {
    radar.classList.toggle("is-scanning", armed);
    radar.setAttribute("aria-pressed", String(armed));
    radar.setAttribute("aria-disabled", String(!canToggle));
  }
  el("write-source-list").inert = armed;
  el("new-source").disabled = armed;
  el("write-format-btn").disabled = el("write-wipe-btn").disabled = armed || !hwState.nfcEnabled;

  const syncUid = pendingStickerSync && pendingStickerSync.cardId === selectedWriteSourceId
    ? pendingStickerSync.expectedTag?.uid
    : "";
  if (cancelSyncBtn) cancelSyncBtn.hidden = armed || !syncUid;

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
      (!activeSession?.sourceId && (selectedWriteSourceId === "__draft__" || selectedWriteSourceId === "__scanned__"));
    note.textContent = activeSession?.targetSnapshot?.uid
      ? `单次指定同步 · 仅写入标签 ${activeSession.targetSnapshot.uid}，轻点此处停止`
      : op === "batch"
        ? "已锁定当前卡片，轻点此处停止写入"
        : (activeIsTemp && op !== "format" && op !== "wipe")
          ? "正在写入临时卡片（未保存至卡包），轻点此处停止"
          : "请保持贴合，轻点此处停止写入";
  } else {
    const selectedIsTemp = selectedWriteSourceId === "__draft__" || selectedWriteSourceId === "__scanned__";
    title.textContent = resolved ? `等待写入 · ${resolved.label}` : available ? "等待选择写入卡片" : "暂无可写入内容";
    note.textContent = settling
      ? "正在核对上次写入结果，请稍候…"
      : syncUid
      ? `待单次同步至标签 ${syncUid}（轻点此处重试）`
      : resolved
        ? (selectedIsTemp ? "临时卡片（未保存至卡包）· 轻点此处开始写入" : "轻点此处开始写入，将标签靠近设备背面")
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
  const resolved = (type === "batch" || type === "write") ? resolveWritePayload(options.sourceId || selectedWriteSourceId) : null;
  const sourceId = options.sourceId ?? (resolved ? selectedWriteSourceId : "");
  const label = options.label ?? (resolved?.label || "");
  const targetSnapshot = options.targetSnapshot ? normalizeTargetTagSnapshot(options.targetSnapshot) : null;
  if (options.requireTarget && (!targetSnapshot || typeof bridge?.startWriteModeWithGuard !== "function")) {
    showToast("无法锁定目标贴纸快照，已拒绝开始指定同步", true);
    return false;
  }

  writeSessionCount = 0;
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

  const items = draft ? [draft] : [];
  const writable = cards.filter(c => c.ndefBase64).length;
  const hasScannedTemp = !scannedWriteDismissed && Boolean(scannedData?.hasNdef && scannedData.ndefBase64);
  const hasTempSource = Boolean(draft || hasScannedTemp);
  el("source-count").textContent = "卡包 " + cards.length + " 张 · 可写入 " + writable + " 张" + (hasTempSource ? " · 含临时卡片" : "");
  if (hasScannedTemp) {
    const formName = (el("card-name")?.value || "").trim();
    items.push({
      id: "__scanned__",
      name: formName || "临时卡片",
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
      sub: card.ndefBase64 ? (isGlobalInfoHidden() ? "已隐藏内容" : card.summary || "NDEF 数据") : card.uid ? "仅卡号，无法写入普通贴纸" : "没有可写入的 NDEF 数据",
      theme: card.theme || "copper",
      bgImage: card.bgImage || "",
      size: base64ByteLength(card.ndefBase64),
      writable: Boolean(card.ndefBase64), uidOnly: Boolean(card.uid),
    });
  }

  // If previously selected card was deleted, clear selection
  if (selectedWriteSourceId && !resolveWritePayload(selectedWriteSourceId)) {
    selectedWriteSourceId = "";
  }

  const writableItems = items.filter((it) => it.writable);

  // Auto-select the first writable card so Write tab & autoWrite are immediately ready
  if (!selectedWriteSourceId && writableItems.length > 0) {
    selectedWriteSourceId = writableItems[0].id;
  }
  const unwritableItems = items.filter((it) => !it.writable);

  const selectedWritableIdx = writableItems.findIndex((it) => it.id === selectedWriteSourceId);
  if (selectedWritableIdx >= 3) writeWritableExpanded = true;

  const appendSourceItem = (it) => {
    const isTempItem = it.id === "__draft__" || it.id === "__scanned__";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "write-source-item"
      + (selectedWriteSourceId === it.id ? " is-selected" : "")
      + (isTempItem ? " is-temp-source" : "");
    btn.disabled = !it.writable;
    btn.setAttribute("role","radio");
    btn.setAttribute("aria-checked",String(selectedWriteSourceId === it.id));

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

    let suppressDraftClick = false;
    btn.addEventListener("click", () => {
      if (suppressDraftClick) { suppressDraftClick = false; return; }
      if (hwState.writeMode || writeSessionCtrl.isLocked()) {
        const active = writeSessionCtrl.getActive();
        showToast(active?.label ? `正在写入「${active.label}」，请先停止后再切换卡片` : "正在写入中，请先停止后再切换卡片", true);
        return;
      }
      selectedWriteSourceId = it.id;
      if (pendingStickerSync && pendingStickerSync.cardId !== it.id) pendingStickerSync = null;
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
        if (hwState.writeMode) return;
        if (it.id === "__draft__") {
          draft = null;
        } else if (it.id === "__scanned__") {
          scannedWriteDismissed = true;
        }
        if (selectedWriteSourceId === it.id) selectedWriteSourceId = "";
        renderWriteSources();
        showToast("已移除临时卡片");
      };
      delBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        removeDraft();
      });

      let pid = null, sx = 0, sy = 0, baseOffset = 0, curOffset = 0, swiping = false;
      const setX = (x, animate = false) => {
        curOffset = x;
        btn.style.transition = animate ? "transform 200ms cubic-bezier(0.2, 0, 0, 1)" : "none";
        btn.style.transform = x ? `translate3d(${x}px, 0, 0)` : "";
      };
      btn.addEventListener("pointerdown", (e) => {
        if (hwState.writeMode || (e.button && e.button !== 0)) return;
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
          try { btn.setPointerCapture(pid); } catch (err) { logError("app", err); }
        }
        const next = Math.min(0, Math.max(-116, baseOffset + dx));
        setX(next, false);
      });
      const finishSwipe = (e) => {
        if (e.pointerId !== pid) return;
        pid = null;
        if (!swiping) return;
        suppressDraftClick = true;
        swiping = false;
        if (curOffset <= -102) {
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
      list.append(wrap);
    } else {
      list.append(btn);
    }
  };

  const visibleWritable = writeWritableExpanded ? writableItems : writableItems.slice(0, 3);
  for (const it of visibleWritable) appendSourceItem(it);

  if (writableItems.length > 3) {
    const foldBtn = document.createElement("button");
    foldBtn.type = "button";
    foldBtn.className = "write-fold-btn";
    const rest = writableItems.length - 3;
    foldBtn.innerHTML = `<span>${writeWritableExpanded ? "收起部分可写卡片" : `展开其余 ${rest} 张可写卡片`}</span><span class="write-fold-arrow">${writeWritableExpanded ? "▴" : "▾"}</span>`;
    foldBtn.addEventListener("click", () => {
      writeWritableExpanded = !writeWritableExpanded;
      renderWriteSources();
    });
    list.append(foldBtn);
  }

  if (unwritableItems.length > 0) {
    const foldBtn = document.createElement("button");
    foldBtn.type = "button";
    foldBtn.className = "write-fold-btn";
    foldBtn.innerHTML = `<span>不支持写入的卡片（${unwritableItems.length} 张）</span><span class="write-fold-arrow">${writeUnwritableExpanded ? "收起 ▴" : "展开 ▾"}</span>`;
    foldBtn.addEventListener("click", () => {
      writeUnwritableExpanded = !writeUnwritableExpanded;
      renderWriteSources();
    });
    list.append(foldBtn);
    if (writeUnwritableExpanded) {
      for (const it of unwritableItems) appendSourceItem(it);
    }
  }

  updateWriteUi();
}

function toggleWriteMode() {
  if (!hwState.nfcEnabled) {
    showToast("请先开启系统 NFC", true);
    bridge?.openNfcSettings?.();
    return;
  }
  if (hwState.writeMode || writeSessionCtrl.isLocked()) {
    pendingStickerSync = null;
    writeSessionCtrl.stop();
    bridge?.stopWriteMode();
    updateWriteUi();
    emitHaptic(false);
    return;
  }
  if (writeSessionCtrl.isSettling()) {
    showToast("正在核对上次写入结果，请稍候…", false);
    return;
  }
  if (pendingStickerSync && pendingStickerSync.cardId === selectedWriteSourceId) {
    const data = resolveWritePayload(pendingStickerSync.cardId);
    if (!data?.ndefBase64) {
      showToast("同步来源卡片已失效，请重新选择", true);
      pendingStickerSync = null;
      updateWriteUi();
      return;
    }
    emitHaptic(false);
    beginWrite("write", data.ndefBase64, {
      sourceId: pendingStickerSync.cardId,
      label: data.label,
      targetSnapshot: pendingStickerSync.expectedTag,
      requireTarget: true,
    });
    return;
  }
  pendingStickerSync = null;
  ensureWriteSourceSelected();
  const data = resolveWritePayload(selectedWriteSourceId);
  if (data) {
    emitHaptic(false);
    beginWrite("batch", data.ndefBase64, {
      sourceId: selectedWriteSourceId,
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
  pendingStickerSync = null;
  updateWriteUi();
  showToast("已退出单次指定同步", false);
});

function maintainTag(type) {
  proToolsCtrl?.closeToolSheet?.();
  const format = type === "format";
  confirmTask(format ? "格式化空白贴纸" : "清空贴纸内容",
    format ? "仅用于未初始化的空白贴纸。格式化可能覆盖原有数据，已支持 NDEF 的贴纸会跳过。" :
    "将用空记录覆盖现有 NDEF 内容，无法撤销。不会修改 UID。",
    format ? "准备格式化" : "准备清空", () => beginWrite(type, bridge?.encodeNdef("empty", "", "")));
}
el("write-format-btn").onclick = () => maintainTag("format");
el("write-wipe-btn").onclick = () => maintainTag("wipe");



// ---------------------------------------------------------------------------
// 9. Custom Background Picker Helpers
// ---------------------------------------------------------------------------
function previewThumbStyle(imgEl, rawStyle) {
  if (!imgEl) return;
  const st = normalizeBgStyle(rawStyle);
  imgEl.style.opacity = (st.opacity / 100).toFixed(2);
  imgEl.style.objectPosition = `${st.posX.toFixed(1)}% ${st.posY.toFixed(1)}%`;
  imgEl.style.transform = st.scale !== 100 ? `scale(${(st.scale / 100).toFixed(2)})` : "";
  imgEl.style.filter = st.blur > 0 ? `blur(${Math.min(4, st.blur * 0.4)}px)` : "";
}

function renderCreateBgPreview() { updateClearButtonState(); }

function renderEditBgPreview() {
  const img = el("edit-bg-preview");
  const placeholder = el("edit-bg-placeholder");
  const pickBtn = el("edit-bg-pick");
  const adjustBtn = el("edit-bg-adjust");
  const clearBtn = el("edit-bg-clear");
  const thumb = el("edit-bg-thumb");
  if (!img || !pickBtn) return;
  const hasBg = Boolean(editBgFile);
  if (hasBg) {
    img.src = bgUrlFor(editBgFile);
    img.hidden = false;
    previewThumbStyle(img, editBgStyle);
  } else {
    img.removeAttribute("src");
    img.hidden = true;
    img.style.opacity = "";
    img.style.objectPosition = "";
    img.style.transform = "";
    img.style.filter = "";
  }
  if (placeholder) placeholder.hidden = hasBg;
  if (thumb) thumb.dataset.hasBg = String(hasBg);
  pickBtn.textContent = hasBg ? "更换图片" : "选择图片";
  if (adjustBtn) adjustBtn.hidden = !hasBg;
  if (clearBtn) clearBtn.hidden = !hasBg;
  updateEditAppearanceDot();
}

el("edit-bg-pick")?.addEventListener("click", () => {
  bridge?.pickCardImage("edit");
});

el("edit-bg-adjust")?.addEventListener("click", () => {
  if (editBgFile) openBgEditor("edit");
});

el("edit-bg-thumb")?.addEventListener("click", () => {
  if (editBgFile) openBgEditor("edit");
  else bridge?.pickCardImage("edit");
});

el("edit-bg-clear")?.addEventListener("click", () => {
  editBgFile = "";
  editBgStyle = { ...DEFAULT_BG_STYLE };
  renderEditBgPreview();
});

function setSliderProgress(inputEl, value) {
  if (!inputEl) return;
  const min = Number(inputEl.min || 0);
  const max = Number(inputEl.max || 100);
  const pct = max > min ? ((value - min) / (max - min)) * 100 : 0;
  inputEl.style.setProperty("--pct", `${Math.min(100, Math.max(0, pct)).toFixed(2)}%`);
}

function syncBgEditorUi() {
  const st = normalizeBgStyle(bgEditorDraft);
  const opEl = el("bg-slider-opacity");
  const scEl = el("bg-slider-scale");
  const srEl = el("bg-slider-scrim");
  const blEl = el("bg-slider-blur");
  opEl.value = String(st.opacity);
  setSliderProgress(opEl, st.opacity);
  el("bg-val-opacity").textContent = `${Math.round(st.opacity)}%`;
  scEl.value = String(st.scale);
  setSliderProgress(scEl, st.scale);
  el("bg-val-scale").textContent = `${Math.round(st.scale)}%`;
  srEl.value = String(st.scrim);
  setSliderProgress(srEl, st.scrim);
  el("bg-val-scrim").textContent = `${Math.round(st.scrim)}%`;
  blEl.value = String(st.blur);
  setSliderProgress(blEl, st.blur);
  el("bg-val-blur").textContent = `${st.blur}px`;
  el("bg-pure-toggle").checked = st.hideName;
  for (const btn of document.querySelectorAll("#bg-ink-seg .bg-ink-btn")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.ink === st.ink));
  }
  applyCardBgStyle(el("bg-editor-card"), el("bg-editor-img"), el("bg-editor-scrim"), st, true);
}

function openBgEditor(target, cardId = "") {
  let file = "";
  let theme = "copper";
  let name = "卡片名称";
  if (target === "card") {
    const card = cards.find((c) => c.id === cardId);
    if (!card || !card.bgImage) return;
    file = card.bgImage;
    bgEditorCardId = card.id;
    bgEditorDraft = normalizeBgStyle(card.bgStyle);
    theme = card.theme || "copper";
    name = (card.name || "").trim() || "卡片名称";
  } else {
    file = target === "edit" ? editBgFile : createBgFile;
    if (!file) return;
    bgEditorCardId = "";
    bgEditorDraft = normalizeBgStyle(target === "edit" ? editBgStyle : createBgStyle);
    theme = target === "edit" ? editSwatch : selectedSwatch;
    name = (target === "edit" ? el("edit-name").value : el("card-name").value).trim() || "卡片名称";
  }
  bgEditorTarget = target;
  el("bg-editor-replace").hidden = target !== "card";
  el("bg-editor-remove").hidden = target !== "card";
  applyCardThemeVisual(el("bg-editor-card"), theme || "copper");
  el("bg-editor-name").textContent = name;
  el("bg-editor-img").src = bgUrlFor(file);
  syncBgEditorUi();
  bgEditorOpen = true;
  el("bg-editor-backdrop").classList.add("is-open");
  el("bg-editor-backdrop").setAttribute("aria-hidden", "false");
  el("bg-editor-sheet").classList.add("is-open");
  el("bg-editor-sheet").setAttribute("aria-hidden", "false");
  syncBackInterceptor();
}

function openBgEditorForCard(cardId) {
  openBgEditor("card", cardId);
}

function closeBgEditor(commit = true) {
  if (!bgEditorOpen) return;
  if (commit) {
    const clean = normalizeBgStyle(bgEditorDraft);
    if (bgEditorTarget === "card" && bgEditorCardId) {
      const targetId = bgEditorCardId;
      const ok = commitCards((draft) => {
        const c = draft.find((item) => item.id === targetId);
        if (c) c.bgStyle = clean;
        return draft;
      }, { errorMsg: "背景样式保存失败，已回滚" });
      if (ok) {
        renderWallet();
        renderWriteSources();
        if (focusCardId === targetId) renderFocusStage();
      }
    } else if (bgEditorTarget === "edit") {
      editBgStyle = clean;
      renderEditBgPreview();
    } else if (bgEditorTarget === "create") {
      createBgStyle = clean;
      renderCreateBgPreview();
    }
  }
  bgEditorOpen = false;
  bgEditorTarget = null;
  bgEditorCardId = "";
  el("bg-editor-replace").hidden = true;
  el("bg-editor-remove").hidden = true;
  el("bg-editor-backdrop").classList.remove("is-open");
  el("bg-editor-backdrop").setAttribute("aria-hidden", "true");
  el("bg-editor-sheet").classList.remove("is-open");
  el("bg-editor-sheet").setAttribute("aria-hidden", "true");
  syncBackInterceptor();
}

el("bg-editor-replace").addEventListener("click", () => {
  const cid = bgEditorCardId;
  if (!cid) return;
  pendingDirectBgCardId = cid;
  bridge?.pickCardImage("create");
});
el("bg-editor-remove").addEventListener("click", () => {
  const cid = bgEditorCardId;
  if (!cid) return;
  const existing = cards.find((c) => c.id === cid);
  if (!existing) return closeBgEditor(false);
  const oldImg = existing.bgImage || "";
  const ok = commitCards(
    (draft) => {
      const c = draft.find((item) => item.id === cid);
      if (c) {
        c.bgImage = "";
        c.bgStyle = null;
      }
      return draft;
    },
    { candidateImagesToClean: oldImg ? [oldImg] : [], errorMsg: "移除背景图失败，已回滚" }
  );
  if (!ok) return;
  renderWallet();
  renderWriteSources();
  if (focusCardId === cid) renderFocusStage();
  closeBgEditor(false);
  showToast("已移除背景图");
});
el("bg-editor-backdrop").addEventListener("click", () => closeBgEditor(true));
el("bg-editor-close").addEventListener("click", () => closeBgEditor(true));
el("bg-editor-done").addEventListener("click", () => closeBgEditor(true));
el("bg-editor-reset").addEventListener("click", () => {
  bgEditorDraft = { ...DEFAULT_BG_STYLE };
  syncBgEditorUi();
});

el("bg-slider-opacity").addEventListener("input", (e) => { bgEditorDraft.opacity = Number(e.target.value); syncBgEditorUi(); });
el("bg-slider-scale").addEventListener("input", (e) => { bgEditorDraft.scale = Number(e.target.value); syncBgEditorUi(); });
el("bg-slider-scrim").addEventListener("input", (e) => { bgEditorDraft.scrim = Number(e.target.value); syncBgEditorUi(); });
el("bg-slider-blur").addEventListener("input", (e) => { bgEditorDraft.blur = Number(e.target.value); syncBgEditorUi(); });
el("bg-pure-toggle").addEventListener("change", (e) => { bgEditorDraft.hideName = e.target.checked; syncBgEditorUi(); });
for (const btn of document.querySelectorAll("#bg-ink-seg .bg-ink-btn")) {
  btn.addEventListener("click", () => {
    bgEditorDraft.ink = btn.dataset.ink;
    syncBgEditorUi();
  });
}

// Drag directly on #bg-editor-card to reposition image focal point (posX / posY)
(() => {
  const card = el("bg-editor-card");
  let active = false, sx = 0, sy = 0, baseX = 50, baseY = 50;
  const startDrag = (clientX, clientY) => {
    active = true;
    sx = clientX;
    sy = clientY;
    baseX = bgEditorDraft.posX;
    baseY = bgEditorDraft.posY;
  };
  const moveDrag = (clientX, clientY) => {
    if (!active) return;
    const rect = card.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dxPct = ((clientX - sx) / rect.width) * 125;
    const dyPct = ((clientY - sy) / rect.height) * 125;
    bgEditorDraft.posX = Math.min(100, Math.max(0, baseX - dxPct));
    bgEditorDraft.posY = Math.min(100, Math.max(0, baseY - dyPct));
    syncBgEditorUi();
  };
  const endDrag = () => { active = false; };

  card.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1) return;
    e.preventDefault();
    startDrag(e.touches[0].clientX, e.touches[0].clientY);
  }, { passive: false });
  card.addEventListener("touchmove", (e) => {
    if (!active || e.touches.length !== 1) return;
    e.preventDefault();
    moveDrag(e.touches[0].clientX, e.touches[0].clientY);
  }, { passive: false });
  card.addEventListener("touchend", endDrag, { passive: true });
  card.addEventListener("touchcancel", endDrag, { passive: true });

  card.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    startDrag(e.clientX, e.clientY);
  });
  window.addEventListener("mousemove", (e) => {
    if (active) moveDrag(e.clientX, e.clientY);
  });
  window.addEventListener("mouseup", endDrag);
})();





// ---------------------------------------------------------------------------
// 10. Read Form & One-Tap Clear
// ---------------------------------------------------------------------------
let scanPreviewCompact = false;

function setScanPreviewCompact(compact) {
  scanPreviewCompact = Boolean(compact) && Boolean(scannedData);
  const bar = el("scan-compact-bar");
  const body = el("scan-preview-body");
  if (bar) bar.hidden = !scanPreviewCompact;
  if (body) body.hidden = scanPreviewCompact;
  if (scanPreviewCompact && scannedData && el("scan-compact-text")) {
    if (scannedData.transitInfo?.ok) {
      const tName = proToolsCtrl?.buildTransitCardName?.(scannedData.transitInfo) || scannedData.transitInfo.cardName || "智能卡";
      const tUid = scannedData.transitInfo.uidMasked ? ` · ${scannedData.transitInfo.uidMasked}` : "";
      el("scan-compact-text").textContent = `已读：${tName}${tUid}`;
    } else {
      const chip = scannedData.health?.chipFamily || scannedData.chipModel || "NFC 标签";
      const uid = scannedData.uid ? ` · ${scannedData.uid}` : "";
      el("scan-compact-text").textContent = `已读：${chip}${uid}`;
    }
  }
}

function syncReadHeroCard() {
  const showPreview = Boolean(scannedData);
  el("scan-preview").hidden = !showPreview;
  el("radar-box").hidden = false;
  if (!showPreview) {
    scanPreviewCompact = false;
    if (el("scan-compact-bar")) el("scan-compact-bar").hidden = true;
    if (el("scan-preview-body")) el("scan-preview-body").hidden = false;
  } else {
    setScanPreviewCompact(scanPreviewCompact);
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

function toggleScanMode() {
  if (!hwState.nfcEnabled) {
    showToast("请先开启系统 NFC", true);
    bridge?.openNfcSettings?.();
    return;
  }
  const next = !hwState.scanMode;
  if (next) {
    if (hwState.writeMode || writeSessionCtrl.isLocked()) {
      writeSessionCtrl.stop();
      bridge?.stopWriteMode?.();
    }
    stopLabTools?.(true);
    stopProTools?.(true);
    activeReadScanSessionId = `read_scan_${++readScanSeq}_${Date.now().toString(36)}`;
  } else {
    activeReadScanSessionId = "";
  }
  hwState.scanMode = next;
  updateScanUi();
  try {
    if (next && typeof bridge?.startScanSession === "function") {
      bridge.startScanSession(activeReadScanSessionId, "read");
    } else {
      bridge?.setScanMode?.(next);
    }
  } catch (err) {
    logError("app.toggleScanMode", err);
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
  const isUnfilledTransit = Boolean(scannedData?.transitInfo?.ok) && !transitFormFilled;
  grp.hidden = !(currentKind === "uid" || (Boolean(scannedData) && !isUnfilledTransit));
}

function utf8ByteLength(str) {
  try {
    return new TextEncoder().encode(String(str || "")).length;
  } catch {
    return String(str || "").length * 2;
  }
}

function isScannedDataUnmodified() {
  if (!scannedData?.hasNdef || !scannedData.ndefBase64) return false;
  if (isInlineSceneKind(currentKind)) return false;
  const k = scannedData.kind || "raw";
  if (k === "url") return currentKind === "url" && (el("input-url")?.value.trim() || "") === (scannedData.payloadText || "");
  if (k === "text") return currentKind === "text" && (el("input-text")?.value.trim() || "") === (scannedData.payloadText || "");
  if (k === "wifi") {
    return currentKind === "wifi" &&
      (el("input-ssid")?.value.trim() || "") === (scannedData.payloadText || "") &&
      (el("input-pass")?.value || "") === (scannedData.wifiPass || "");
  }
  return currentKind === "url" || currentKind === "text" || currentKind === "wifi";
}

function estimateFormNdefBytes() {
  if (currentKind === "uid") return 0;
  if (isScannedDataUnmodified()) {
    return base64ByteLength(scannedData.ndefBase64);
  }
  if (currentKind === "url") {
    const v = (el("input-url")?.value || "").trim();
    return v ? utf8ByteLength(v) + 7 : 0;
  }
  if (currentKind === "text") {
    const v = (el("input-text")?.value || "").trim();
    return v ? utf8ByteLength(v) + 10 : 0;
  }
  if (currentKind === "wifi") {
    const ssid = (el("input-ssid")?.value || "").trim();
    if (!ssid) return 0;
    const pass = el("input-pass")?.value || "";
    return utf8ByteLength(ssid) + utf8ByteLength(pass) + 58;
  }
  if (currentKind === "music-tpl") {
    const raw = (el("lab-tpl-url")?.value || "").trim();
    if (!raw) return 0;
    const res = labCtrl?.resolveMusicCardTarget?.(raw);
    const uri = res?.finalUri || raw;
    return utf8ByteLength(uri) + 7 + (res?.aarPkg ? utf8ByteLength(res.aarPkg) + 22 : 0);
  }
  if (currentKind === "app-launch") {
    const uri = (el("tpl-app-uri")?.value || "").trim();
    const pkg = (el("tpl-app-pkg")?.value || "").trim();
    if (!uri && !pkg) return 0;
    return (uri ? utf8ByteLength(uri) + 7 : 0) + (pkg ? utf8ByteLength(pkg) + 22 : 0);
  }
  if (currentKind === "car-nav") {
    const dest = (el("tpl-nav-dest")?.value || "").trim();
    const coords = (el("tpl-nav-coords")?.value || "").trim();
    if (!dest && !coords) return 0;
    const navApp = proToolsCtrl?.getNavApp?.() || "amap_web";
    const aarExtra = navApp === "amap" || navApp === "baidu" ? 42 : 0;
    return utf8ByteLength(dest) * 2 + utf8ByteLength(coords) + 64 + aarExtra;
  }
  if (currentKind === "move-car") {
    const phone = (el("tpl-move-phone")?.value || "").trim();
    if (!phone) return 0;
    const body = (proToolsCtrl?.getMoveMode?.() === "sms" ? (el("tpl-move-body")?.value || "").trim() : "");
    return utf8ByteLength(phone) + (body ? utf8ByteLength(body) * 2 + 8 : 0) + 12;
  }
  if (currentKind === "bt-oob") {
    const mac = (el("tpl-bt-mac")?.value || "").trim();
    if (!mac) return 0;
    const dev = (el("tpl-bt-devname")?.value || "").trim();
    return 44 + (dev ? utf8ByteLength(dev) + 2 : 0);
  }
  if (currentKind === "vcard") {
    const parts = ["rc-vc-name", "rc-vc-phone", "rc-vc-email", "rc-vc-url"].map((id) => (el(id)?.value || "").trim());
    if (!parts.some(Boolean)) return 0;
    return parts.reduce((s, p) => s + (p ? utf8ByteLength(p) + 14 : 0), 56);
  }
  if (currentKind === "smart-home") {
    const mode = proToolsCtrl?.getHomeMode?.() || "shortcut";
    const v = (el(mode === "shortcut" ? "tpl-home-sc-name" : "tpl-home-wh-url")?.value || "").trim();
    if (!v) return 0;
    return (mode === "shortcut" ? utf8ByteLength(v) * 2 + 34 : utf8ByteLength(v) + 7);
  }
  if (currentKind === "auto-task") {
    return proToolsCtrl?.hasAutoSteps?.() ? 36 : 0;
  }
  if (currentKind === "pay-link") {
    const h = (el("tpl-pay-handle")?.value || "").trim();
    return h ? utf8ByteLength(h) + 28 : 0;
  }
  if (currentKind === "quick-link") {
    const mode = proToolsCtrl?.getQuickLinkMode?.() || "search";
    const v = (el(mode === "social" ? "tpl-ql-handle" : "tpl-ql-query")?.value || "").trim();
    return v ? utf8ByteLength(v) * 2 + 34 : 0;
  }
  if (currentKind === "ice-card") {
    const parts = ["tpl-ice-name", "tpl-ice-medical", "tpl-ice-phone", "tpl-ice-note"].map((id) => (el(id)?.value || "").trim());
    if (!parts.some(Boolean)) return 0;
    return parts.reduce((s, p) => s + (p ? utf8ByteLength(p) + 12 : 0), 34);
  }
  if (currentKind === "print-tag") {
    const any = ["tpl-3d-name", "tpl-3d-brand", "tpl-3d-color", "tpl-3d-nozzle-min"].some((id) => Boolean((el(id)?.value || "").trim()));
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
  const hasInlineScene = isInlineSceneKind(currentKind) && (
    (currentKind === "music-tpl" && Boolean((el("lab-tpl-url")?.value || "").trim())) ||
    (currentKind === "vcard" && ["rc-vc-name", "rc-vc-phone", "rc-vc-email", "rc-vc-url"].some((id) => Boolean((el(id)?.value || "").trim()))) ||
    Boolean(proToolsCtrl?.hasInlineSceneInput?.(currentKind))
  );
  return Boolean(
    scannedData ||
    createBgFile ||
    hasInlineScene ||
    el("card-name").value.trim() ||
    el("input-url").value.trim() ||
    el("input-text").value.trim() ||
    el("input-ssid").value.trim() ||
    el("input-pass").value ||
    el("input-uid").value.trim()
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
  el("card-name").value = "";
  el("input-url").value = "";
  el("input-text").value = "";
  el("input-ssid").value = "";
  el("input-pass").value = "";
  el("input-uid").value = "";
  clearInlineVcardInputs();
  labCtrl?.clearTemplateForm?.("music-tpl");
  for (const sk of ["app-launch", "car-nav", "bt-oob", "move-car", "smart-home", "auto-task", "pay-link", "quick-link", "ice-card", "print-tag"]) {
    proToolsCtrl?.clearToolPaneInputs?.(sk);
  }
  if (deleteStagedBg && createBgFile) bridge?.deleteCardImage(createBgFile);
  createBgFile = "";
  createBgStyle = { ...DEFAULT_BG_STYLE };
  renderCreateBgPreview();
}

function clearCreateForm(showFeedback = false, deleteStagedBg = true) {
  resetCreateFormInputs(deleteStagedBg);
  scannedData = null;
  transitFormFilled = false;
  scannedWriteDismissed = false;
  scanPreviewCompact = false;
  proToolsCtrl?.renderReadTransitCard?.(null);
  if (el("scan-generic-rows")) el("scan-generic-rows").hidden = false;
  syncReadHeroCard();
  setCreateSwatch(pickNextCardTheme());
  setFormStatus(showFeedback ? "已清除当前填写内容" : "", false);
  updateClearButtonState();
  renderWriteSources();
}



const READ_FORM_INPUT_IDS = [
  "card-name", "input-url", "input-text", "input-ssid", "input-pass", "input-uid",
  "lab-tpl-url", "tpl-app-uri", "tpl-app-pkg", "tpl-nav-dest", "tpl-nav-coords",
  "tpl-move-phone", "tpl-move-body", "tpl-bt-mac", "tpl-bt-devname",
  "rc-vc-name", "rc-vc-phone", "rc-vc-email", "rc-vc-url",
  "tpl-home-sc-name", "tpl-home-wh-url",
  "tpl-pay-handle", "tpl-pay-amount", "tpl-pay-currency", "tpl-pay-note", "tpl-ql-query", "tpl-ql-handle",
  "tpl-ice-name", "tpl-ice-medical", "tpl-ice-phone", "tpl-ice-note",
  "tpl-3d-name", "tpl-3d-brand", "tpl-3d-color", "tpl-3d-nozzle-min"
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

function setKind(kind, opts = {}) {
  const nextKind = BASE_KINDS.has(kind) || isInlineSceneKind(kind) ? kind : "url";
  currentKind = nextKind;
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

  const nameInput = el("card-name");
  if (nameInput) {
    nameInput.placeholder = isScene
      ? INLINE_SCENE_META[nextKind].ph
      : (BASE_NAME_PH[nextKind] || "如：碰一碰 / 家门禁 / 客厅 Wi-Fi");
  }

  const writeBtn = el("write-direct-btn");
  if (writeBtn) {
    writeBtn.hidden = nextKind === "uid" && !scannedData?.hasNdef;
  }

  if (isScene && scannedData && !opts.keepExpandedPreview) {
    setScanPreviewCompact(true);
  }

  syncUidFieldVisibility();
  updateClearButtonState();
}

for (const btn of document.querySelectorAll(".kind-btn")) {
  btn.addEventListener("click", () => {
    scannedData = null;
    transitFormFilled = false;
    proToolsCtrl?.renderReadTransitCard?.(null);
    if (el("scan-generic-rows")) el("scan-generic-rows").hidden = false;
    scanPreviewCompact = false;
    syncReadHeroCard();
    setKind(btn.dataset.kind);
  });
}

for (const tile of document.querySelectorAll(".scene-tile[data-inline-scene]")) {
  tile.addEventListener("click", () => {
    const key = tile.dataset.inlineScene;
    if (!key) return;
    emitHaptic(false);
    setKind(key);
    setFormStatus("", false);
  });
}

el("active-scene-chip")?.addEventListener("click", () => {
  emitHaptic(false);
  setKind("url");
});

for (const sw of document.querySelectorAll("#create-swatches .swatch")) {
  sw.addEventListener("click", () => {
    selectedSwatch = sw.dataset.themeCard;
    for (const s of document.querySelectorAll("#create-swatches .swatch")) {
      s.classList.toggle("is-selected", s === sw);
      s.setAttribute("aria-pressed", String(s === sw));
    }
  });
}

function setFormStatus(msg, error = false) {
  const node = el("form-status");
  node.textContent = msg;
  node.dataset.error = String(error);
}

function buildInlineVcardObject(overrideName = "") {
  const vcName = (el("rc-vc-name")?.value || "").trim();
  const vcPhone = (el("rc-vc-phone")?.value || "").trim();
  const vcEmail = (el("rc-vc-email")?.value || "").trim();
  const vcUrl = (el("rc-vc-url")?.value || "").trim();
  if (!vcName && !vcPhone && !vcEmail && !vcUrl) {
    setFormStatus("请至少填写一项名片信息", true);
    return null;
  }
  const ndefBase64 = bridge?.encodeVcard?.(vcName, vcPhone, vcEmail, vcUrl) || "";
  if (!ndefBase64) {
    setFormStatus("电子名片编码失败", true);
    return null;
  }
  const summary = [vcName, vcPhone, vcEmail, vcUrl].filter(Boolean).join(" / ");
  const name = String(overrideName || el("card-name")?.value || "").trim() || (vcName ? `名片 · ${vcName}` : "电子名片");
  return {
    id: "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name,
    kind: "vcard",
    summary,
    payloadText: summary,
    wifiPass: "",
    vcName,
    vcPhone,
    vcEmail,
    vcUrl,
    ndefBase64,
    uid: "",
    sak: "",
    techs: "",
    atqa: "",
    ats: "",
    useCount: 0,
    lastUsedAt: 0,
    pinned: false,
    maxSize: 0,
    writable: null,
    theme: "alipay",
    pattern: getDefaultCardPattern(),
    bgImage: createBgFile,
    bgStyle: createBgFile ? normalizeBgStyle(createBgStyle) : null,
    hideInfo: Boolean(scannedData?.transitInfo?.ok),
    createdAt: Date.now(),
  };
}

function buildCurrentFormCard() {
  const rawName = el("card-name").value.trim();

  if (currentKind === "music-tpl") {
    return labCtrl?.buildMusicCard?.(rawName) || null;
  }
  if (currentKind === "vcard") {
    return buildInlineVcardObject(rawName);
  }
  if (isInlineSceneKind(currentKind)) {
    return proToolsCtrl?.buildInlineSceneCard?.(currentKind, rawName) || null;
  }

  const autoBase = currentKind === "uid" ? "门禁卡" : currentKind === "wifi" ? "Wi-Fi 贴纸" : "NFC 贴纸";
  const name = rawName || nextAutoCardName(autoBase);

  const uidRes = normalizeUidInput(el("input-uid").value);
  if (!uidRes.ok) { setFormStatus(uidRes.error, true); return null; }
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
      const parsedEdited = parseSharedLinkText(el("input-url").value.trim());
      const editedUrl = parsedEdited.url || el("input-url").value.trim();
      if (editedUrl && editedUrl !== payloadText) {
        const encoded = bridge?.encodeNdef?.("url", editedUrl, "") || "";
        if (!encoded) { setFormStatus("链接 NDEF 编码失败，请检查输入内容", true); return null; }
        ndefBase64 = encoded;
        summary = editedUrl;
        payloadText = editedUrl;
      }
    } else if (kind === "text") {
      const editedText = el("input-text").value.trim();
      if (editedText && editedText !== payloadText) {
        const encoded = bridge?.encodeNdef?.("text", editedText, "") || "";
        if (!encoded) { setFormStatus("文本 NDEF 编码失败，请检查输入内容", true); return null; }
        ndefBase64 = encoded;
        summary = editedText;
        payloadText = editedText;
      }
    } else if (kind === "wifi") {
      wifiPass = scannedData.wifiPass || el("input-pass").value || "";
      const editedSsid = el("input-ssid").value.trim();
      const editedPass = el("input-pass").value;
      if ((editedSsid && editedSsid !== payloadText) || editedPass !== (scannedData.wifiPass || "")) {
        const finalSsid = editedSsid || payloadText;
        const encoded = bridge?.encodeNdef?.("wifi", finalSsid, editedPass) || "";
        if (!encoded) { setFormStatus("Wi-Fi NDEF 编码失败，请检查名称与密码", true); return null; }
        ndefBase64 = encoded;
        summary = `Wi-Fi · ${finalSsid}`;
        payloadText = finalSsid;
        wifiPass = editedPass;
      }
    }
  } else if (currentKind === "url") {
    const rawUrl = el("input-url").value.trim();
    if (!rawUrl) { setFormStatus("请输入链接地址", true); return null; }
    const parsed = parseSharedLinkText(rawUrl);
    const url = parsed.url || rawUrl;
    const encoded = bridge?.encodeNdef?.("url", url, "") || "";
    if (!encoded) { setFormStatus("链接 NDEF 编码失败，请检查链接格式", true); return null; }
    ndefBase64 = encoded;
    summary = url;
    payloadText = url;
  } else if (currentKind === "text") {
    const text = el("input-text").value.trim();
    if (!text) { setFormStatus("请输入文本内容", true); return null; }
    const encoded = bridge?.encodeNdef?.("text", text, "") || "";
    if (!encoded) { setFormStatus("文本 NDEF 编码失败，请检查输入内容", true); return null; }
    ndefBase64 = encoded;
    summary = text;
    payloadText = text;
  } else if (currentKind === "wifi") {
    const ssid = el("input-ssid").value.trim();
    const pass = el("input-pass").value;
    if (!ssid) { setFormStatus("请输入 Wi-Fi 名称", true); return null; }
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
    id: "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name,
    kind,
    summary,
    payloadText,
    wifiPass,
    ndefBase64,
    uid,
    sak: scannedData?.sak || "",
    techs: scannedData?.techs || "",
    atqa: scannedData?.atqa || "",
    ats: scannedData?.ats || "",
    useCount: 0,
    lastUsedAt: 0,
    pinned: false,
    maxSize: scannedData?.maxSize || 0,
    writable: scannedData?.maxSize ? scannedData.writable : null,
    theme: selectedSwatch,
    pattern: getDefaultCardPattern(),
    bgImage: createBgFile,
    bgStyle: createBgFile ? normalizeBgStyle(createBgStyle) : null,
    hideInfo: false,
    createdAt: Date.now(),
  };
}

el("card-form").addEventListener("submit", (e) => {
  e.preventDefault();
  setFormStatus("", false);
  const card = buildCurrentFormCard();
  if (!card) return;
  const fromMusic = currentKind === "music-tpl";
  const fromScene = isInlineSceneKind(currentKind);
  saveCandidate(card, {
    onSaved(savedCard) {
      if (fromMusic && savedCard) labCtrl?.maybeFetchMusicCover?.(savedCard);
    },
    keepDraftIfRemember: fromScene,
  });
});

el("write-direct-btn")?.addEventListener("click", () => {
  setFormStatus("", false);
  if (currentKind === "uid" && !scannedData?.hasNdef) {
    return showToast("纯 UID 卡片无法写入普通贴纸，请使用 M1 / CUID 写卡或保存到卡包", true);
  }
  if (isScannedDataUnmodified()) {
    pendingStickerSync = null;
    scannedWriteDismissed = false;
    selectedWriteSourceId = "__scanned__";
    renderWriteSources();
    if (landscapeMedia.matches) selectSplitTab("write", true, true);
    else selectTab("write", true, true);
    showToast("已载入临时卡片，将标签靠近设备背面即可写入", false);
    return;
  }

  const card = buildCurrentFormCard();
  if (!card || !card.ndefBase64) return;

  if (currentKind === "auto-task") {
    const ok = commitCards((list) => {
      list.unshift(card);
      return list;
    });
    if (!ok) return;
    renderWallet();
    renderWriteSources();
    if (!userSettings.rememberTemplateDraft) clearCreateForm(false, false);
    pendingStickerSync = null;
    selectedWriteSourceId = card.id;
    if (landscapeMedia.matches) selectSplitTab("write", true, true);
    else selectTab("write", true, true);
    showToast(`已保存组合任务「${card.name}」，将标签靠近设备背面即可写入`, false);
    return;
  }

  draft = {
    id: "__draft__",
    name: card.name || "临时卡片",
    sub: card.summary || card.payloadText || "临时 NDEF 数据",
    theme: card.theme || "glacier",
    size: base64ByteLength(card.ndefBase64),
    writable: true,
    ndefBase64: card.ndefBase64,
  };
  pendingStickerSync = null;
  selectedWriteSourceId = draft.id;
  el("write-result-bar").hidden = true;
  renderWriteSources();
  if (landscapeMedia.matches) selectSplitTab("write", true, true);
  else selectTab("write", true, true);
  showToast(`已载入临时卡片「${draft.name}」，将标签靠近设备背面即可写入`, false);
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
  const isCustom = isHexColor(editSwatch);
  for (const s of document.querySelectorAll("#edit-swatches button.swatch")) {
    const selected = !isCustom && s.dataset.themeCard === editSwatch;
    s.classList.toggle("is-selected", selected);
    s.setAttribute("aria-pressed", String(selected));
  }
  const picker = el("edit-custom-color-swatch");
  const pickerInput = el("edit-custom-color-input");
  if (picker && pickerInput) {
    picker.classList.toggle("is-custom-active", isCustom);
    picker.classList.toggle("is-selected", isCustom);
    if (isCustom) {
      picker.style.setProperty("--custom-swatch", editSwatch.toLowerCase());
      picker.style.color = isLightHex(editSwatch) ? "#1f2024" : "#ffffff";
      pickerInput.value = editSwatch.toLowerCase();
    } else {
      picker.style.removeProperty("--custom-swatch");
      picker.style.color = "#ffffff";
    }
  }
  updateEditAppearanceDot();
}

function updateEditAppearanceDot() {
  const dot = el("edit-app-preview-dot");
  if (!dot) return;
  if (editBgFile) {
    dot.style.background = "";
    dot.style.backgroundImage = `url("${bgUrlFor(editBgFile)}")`;
    dot.removeAttribute("data-theme-card");
  } else if (isHexColor(editSwatch)) {
    dot.style.backgroundImage = "";
    dot.style.background = editSwatch;
    dot.removeAttribute("data-theme-card");
  } else {
    dot.style.backgroundImage = "";
    dot.style.background = "";
    dot.dataset.themeCard = editSwatch || "copper";
  }
}

for (const sw of document.querySelectorAll("#edit-swatches button.swatch")) {
  sw.addEventListener("click", () => setEditSwatch(sw.dataset.themeCard));
}
el("edit-custom-color-input")?.addEventListener("input", (e) => {
  const val = String(e.target.value || "").trim().toLowerCase();
  if (isHexColor(val)) setEditSwatch(val);
});

function setEditPattern(pat) {
  editPattern = normalizeCardPattern(pat);
  for (const btn of document.querySelectorAll("#edit-pattern-seg .edit-pattern-btn")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.pattern === editPattern));
  }
  const wrap = el("edit-pattern-text-wrap");
  if (wrap) wrap.hidden = editPattern !== "glyph";
}
for (const btn of document.querySelectorAll("#edit-pattern-seg .edit-pattern-btn")) {
  btn.addEventListener("click", () => setEditPattern(btn.dataset.pattern));
}

function extractAarFromNdefBase64(b64) {
  if (!b64) return "";
  try {
    const bin = atob(b64);
    const marker = "android.com:pkg";
    const idx = bin.indexOf(marker);
    if (idx < 0) return "";
    const after = bin.slice(idx + marker.length);
    const m = after.match(/^[a-zA-Z0-9._-]+/);
    return (m && m[0].includes(".")) ? m[0] : "";
  } catch {
    return "";
  }
}

function extractVcardFromNdefBase64(b64) {
  if (!b64) return null;
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    if (!text.includes("BEGIN:VCARD")) return null;
    const getField = (prefix) => {
      const m = text.match(new RegExp(`^${prefix}[^:\r\n]*:([^\r\n]+)`, "mi"));
      return m ? m[1].trim() : "";
    };
    return {
      name: getField("FN") || getField("N").replace(/;/g, "").trim(),
      phone: getField("TEL"),
      email: getField("EMAIL"),
      url: getField("URL"),
    };
  } catch {
    return null;
  }
}

function resolveEditableCardModel(card) {
  const sum = String(card.summary || "");
  const pay = String(card.payloadText || "");
  const ndefAar = extractAarFromNdefBase64(card.ndefBase64);

  if (card.kind === "multi" || (Array.isArray(card.multiRecords) && card.multiRecords.length > 0)) {
    return { mode: "multi" };
  }

  if (card.kind === "bluetooth" || (card.kind === "raw" && sum.startsWith("蓝牙配对"))) {
    let mac = card.btMac || "";
    let devName = card.btName || "";
    if (!mac) {
      const macM = (pay + " " + sum).match(/([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})/);
      if (macM) mac = macM[1].toUpperCase();
    }
    if (!devName) {
      const nm = sum.match(/^蓝牙配对\s*·\s*(.+?)\s*\(/);
      if (nm) devName = nm[1].trim();
    }
    return { mode: "bluetooth", btMac: mac, btName: devName };
  }

  const parsedVc = extractVcardFromNdefBase64(card.ndefBase64);
  if (card.kind === "vcard" || parsedVc) {
    return {
      mode: "vcard",
      vcName: card.vcName || parsedVc?.name || "",
      vcPhone: card.vcPhone || parsedVc?.phone || "",
      vcEmail: card.vcEmail || parsedVc?.email || "",
      vcUrl: card.vcUrl || parsedVc?.url || "",
    };
  }

  const isLegacyAppRaw = card.kind === "raw" && (
    sum.startsWith("启动应用") ||
    Boolean(ndefAar) ||
    /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+){2,}$/.test(pay.trim())
  );
  if (card.kind === "url" || isLegacyAppRaw) {
    let aar = card.aarPkg || ndefAar || "";
    if (!aar) {
      const am = sum.match(/AAR:([a-zA-Z0-9._-]+)/);
      if (am) aar = am[1];
      else if (sum.startsWith("启动应用")) {
        const pm = sum.match(/启动应用\s*·\s*([a-zA-Z0-9._-]+)/);
        if (pm) aar = pm[1];
      }
    }
    let urlVal = "";
    if (!isLegacyAppRaw) {
      urlVal = (pay && pay !== card.uid && pay !== aar) ? pay : ((sum && sum !== card.uid && !sum.startsWith("启动应用")) ? sum.replace(/\s*·\s*AAR:\S+$/, "") : "");
    } else if (pay && (pay.includes("://") || pay.startsWith("tel:") || pay.startsWith("sms:") || pay.startsWith("mailto:"))) {
      urlVal = pay;
    }
    return { mode: "url", url: urlVal, aarPkg: aar };
  }

  if (card.kind === "wifi") return { mode: "wifi" };
  if (card.kind === "text") return { mode: "text" };
  if (card.kind === "uid") return { mode: "uid" };
  return { mode: "raw" };
}

function openEditSheet(cardId) {
  const card = cards.find((c) => c.id === cardId);
  if (!card) return;
  editingCardId = cardId;
  editSheetOpen = true;
  editTempBgFiles = [];
  editBgFile = card.bgImage || "";
  editBgStyle = normalizeBgStyle(card.bgStyle);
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
      });
      grpChips.append(b);
    }
  }
  setEditSwatch(card.theme || "copper");
  setEditPattern(card.pattern || "none");
  el("edit-pattern-text").value = card.patternText || "";
  renderEditBgPreview();

  el("edit-group-url").hidden = model.mode !== "url";
  el("edit-group-text").hidden = model.mode !== "text";
  el("edit-group-wifi").hidden = model.mode !== "wifi";
  el("edit-group-bt").hidden = model.mode !== "bluetooth";
  el("edit-group-vcard").hidden = model.mode !== "vcard";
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
  } else if (model.mode === "text") {
    const val = (card.payloadText && card.payloadText !== card.uid)
      ? card.payloadText
      : ((card.summary && card.summary !== card.uid) ? card.summary : "");
    editInitialPayload = val;
    el("edit-text").value = val;
  } else if (model.mode === "wifi") {
    const initialSsid = card.payloadText || (card.summary || "").replace(/^Wi-Fi\s*·\s*/, "");
    let initialPass = card.wifiPass || "";
    if (!initialPass && card.ndefBase64) {
      try { initialPass = bridge?.extractWifiPass?.(card.ndefBase64) || ""; } catch (err) { logError("app", err); }
    }
    editInitialWifi = { ssid: initialSsid, pass: initialPass };
    el("edit-ssid").value = initialSsid;
    el("edit-pass").value = initialPass;
  } else if (model.mode === "bluetooth") {
    editInitialBt = { mac: model.btMac || "", name: model.btName || "" };
    if (el("edit-bt-mac")) el("edit-bt-mac").value = editInitialBt.mac;
    if (el("edit-bt-name")) el("edit-bt-name").value = editInitialBt.name;
  } else if (model.mode === "vcard") {
    editInitialVcard = { name: model.vcName || "", phone: model.vcPhone || "", email: model.vcEmail || "", url: model.vcUrl || "" };
    if (el("edit-vc-name")) el("edit-vc-name").value = editInitialVcard.name;
    if (el("edit-vc-phone")) el("edit-vc-phone").value = editInitialVcard.phone;
    if (el("edit-vc-email")) el("edit-vc-email").value = editInitialVcard.email;
    if (el("edit-vc-url")) el("edit-vc-url").value = editInitialVcard.url;
  } else if (model.mode === "multi") {
    const cnt = Array.isArray(card.multiRecords) ? card.multiRecords.length : 0;
    if (el("edit-multi-summary")) {
      el("edit-multi-summary").textContent = `${cnt > 0 ? `包含 ${cnt} 条记录` : "复合记录"}${card.aarPkg ? ` · AAR:${card.aarPkg}` : ""}${card.summary ? ` — ${card.summary}` : ""}`;
    }
  } else if (model.mode === "raw") {
    el("edit-raw-summary").textContent = card.summary || "已保存的原始 NDEF 字节数据";
  }


  el("edit-write-tag").hidden = !card.ndefBase64;

  const tileBtn = el("edit-set-tile");
  if (tileBtn) {
    const isTile = card.id === (bridge?.getQuickTileCardId?.() || hwState.quickTileCardId || "");
    tileBtn.hidden = !card.ndefBase64;
    tileBtn.textContent = isTile ? "已设为磁贴" : "设为磁贴卡";
  }
  const pinBtn = el("edit-toggle-pin");
  if (pinBtn) {
    pinBtn.textContent = card.pinned ? "取消置顶" : "置顶卡片";
  }
  const scBtn = el("edit-pin-shortcut");
  if (scBtn) {
    scBtn.hidden = !card.ndefBase64 && !card.payloadText;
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
  updateEditAppearanceDot();
  el("edit-backdrop").classList.add("is-open");
  el("edit-backdrop").setAttribute("aria-hidden", "false");
  el("edit-sheet").classList.add("is-open");
  el("edit-sheet").setAttribute("aria-hidden", "false");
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

  let newKind = card.kind;
  let newNdef = card.ndefBase64 || "";
  let newSummary = card.summary || "";
  let newPayload = card.payloadText || "";
  let newWifiPass = card.wifiPass || "";
  let newAarPkg = card.aarPkg || "";
  let newBtMac = card.btMac || "";
  let newBtName = card.btName || "";
  let newVc = { name: card.vcName || "", phone: card.vcPhone || "", email: card.vcEmail || "", url: card.vcUrl || "" };

  if (editModeType === "url") {
    const rawUrl = el("edit-url").value.trim();
    const parsedUrl = rawUrl ? (parseSharedLinkText(rawUrl).url || rawUrl) : "";
    const aar = (el("edit-aar")?.value || "").trim();
    if (!parsedUrl && !aar) { setEditStatus("请至少填写链接或 Android 应用包名 AAR", true); return; }
    if (aar && !aar.includes(".")) { setEditStatus("应用包名格式有误（需包含小数点，如 com.tencent.mm）", true); return; }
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
    const text = el("edit-text").value.trim();
    if (!text) { setEditStatus("文本不能为空", true); return; }
    if (text !== editInitialPayload || !newNdef) {
      const encoded = bridge?.encodeNdef?.("text", text, "") || "";
      if (!encoded) { setEditStatus("文本 NDEF 编码失败，请检查输入内容", true); return; }
      newNdef = encoded;
    }
    newSummary = text;
    newPayload = text;
  } else if (editModeType === "wifi") {
    const ssid = el("edit-ssid").value.trim();
    const pass = el("edit-pass").value;
    if (!ssid) { setEditStatus("Wi-Fi 名称不能为空", true); return; }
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
    const cleanMac = macRaw.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
    if (cleanMac.length !== 12) { setEditStatus("蓝牙 MAC 地址须为 12 位十六进制（如 AA:BB:CC:DD:EE:FF）", true); return; }
    const formattedMac = cleanMac.replace(/(..)(?=.)/g, "$1:");
    const devName = (el("edit-bt-name")?.value || "").trim();
    const unchanged = editInitialBt && formattedMac === editInitialBt.mac && devName === editInitialBt.name;
    if (!unchanged || !newNdef) {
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
    if (!vcName && !vcPhone && !vcEmail && !vcUrl) { setEditStatus("请至少填写一项名片信息", true); return; }
    const unchanged = editInitialVcard && vcName === editInitialVcard.name && vcPhone === editInitialVcard.phone && vcEmail === editInitialVcard.email && vcUrl === editInitialVcard.url;
    if (!unchanged || !newNdef) {
      const encoded = bridge?.encodeVcard?.(vcName, vcPhone, vcEmail, vcUrl) || "";
      if (!encoded) { setEditStatus("电子名片编码失败", true); return; }
      newNdef = encoded;
    }
    newKind = "vcard";
    newVc = { name: vcName, phone: vcPhone, email: vcEmail, url: vcUrl };
    newPayload = [vcName, vcPhone, vcEmail, vcUrl].filter(Boolean).join(" / ");
    newSummary = newPayload;
  } else if (editModeType === "uid") {
    if (!uidRes.uid) { setEditStatus("纯 UID 卡需要保留卡号", true); return; }
    newSummary = `静态卡号 · ${uidRes.uid}`;
  }

  if (editModeType !== "uid" && !String(newNdef || "").trim()) {
    setEditStatus("NDEF 编码数据为空，已阻止保存", true);
    return;
  }

  const prevBg = card.bgImage || "";
  const finalBg = editBgFile || "";
  const candidateCleanup = [
    ...editTempBgFiles.filter((tmp) => tmp !== finalBg),
    ...(prevBg && prevBg !== finalBg ? [prevBg] : []),
  ];
  const editedId = card.id;
  const patternTextVal = editPattern === "glyph" ? [...el("edit-pattern-text").value.trim()].slice(0, 2).join("") : "";
  const normalizedBgStyle = finalBg ? normalizeBgStyle(editBgStyle) : null;

  const ok = commitCards(
    (draft) => {
      const target = draft.find((c) => c.id === editedId);
      if (!target) return draft;
      target.updatedAt = Date.now();
      target.kind = newKind;
      target.name = newName;
      target.uid = uidRes.uid;
      target.group = (el("edit-group")?.value || "").trim().slice(0, 12);
      target.theme = editSwatch;
      target.pattern = editPattern;
      target.patternText = patternTextVal;
      target.bgImage = finalBg;
      target.bgStyle = normalizedBgStyle;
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
      return draft;
    },
    { candidateImagesToClean: candidateCleanup, errorMsg: "保存卡片修改失败，已回滚" }
  );
  if (!ok) return;

  const updated = cards.find((c) => c.id === editedId);
  if (updated && updated.id === hwState.activeHceId && updated.ndefBase64) {
    bridge?.activateHceCard(updated.id, updated.name || "NFC 贴纸", updated.ndefBase64);
  }
  renderWallet();
  renderWriteSources();
  closeEditSheet(true);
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
  const restore = card.id === hwState.activeRootCardId || (desiredEmulation.mode === "root" && desiredEmulation.cardId === card.id);
  if (!hwState.nfcEnabled && !transition) return showToast("请先开启系统 NFC", true);
  if (restore) {
    onBeforeRun?.();
    inlineCardId = "";
    setDesiredEmulation("off");
    reconcileEmulation(card.id);
    return;
  }
  confirmTask("Root 模拟",
    "此操作会重启系统 NFC，期间刷卡会暂时中断。", "继续", () => {
    onBeforeRun?.();
    if (!focusCardId && !card.ndefBase64) {
      startEmulatingCard(card);
    } else {
      setDesiredEmulation("root", card.id);
      reconcileEmulation();
    }
  });
}

function deleteCardById(delId) {
  if (!delId) return;
  const target = cards.find((c) => c.id === delId);
  const oldBg = target?.bgImage || "";
  const ok = commitCards(
    (draft) => draft.filter((c) => c.id !== delId),
    { candidateImagesToClean: oldBg ? [oldBg] : [], errorMsg: "删除卡片失败，已回滚" }
  );
  if (!ok) return;
  if (delId === focusCardId) {
    stopAllEmulationAndCloseFocus();
  } else if (delId === hwState.activeRootCardId || desiredEmulation.cardId === delId || transition?.targetCardId === delId) {
    inlineCardId = "";
    setDesiredEmulation("off");
    reconcileEmulation(delId);
  } else if (delId === hwState.activeHceId) {
    hwState.lastApduStatus = "";
    setDesiredEmulation("off");
    reconcileEmulation();
  }
  if (delId === selectedWriteSourceId) {
    selectedWriteSourceId = "";
    bridge?.stopWriteMode();
  }
  renderWallet();
  renderWriteSources();
}

function openCardMenu(cardId, clientX, clientY) {
  const card = cards.find((c) => c.id === cardId);
  if (!card) return;
  cardMenuCardId = card.id;
  cardMenuOpen = true;
  cardMenuOpenedAt = Date.now();

  const canLocalTrigger = Boolean(card.ndefBase64 || (card.kind !== "uid" && card.payloadText));
  if (el("cmenu-pin-label")) {
    el("cmenu-pin-label").textContent = card.pinned ? "取消置顶" : "置顶卡片";
  }
  if (el("cmenu-shortcut")) {
    el("cmenu-shortcut").hidden = !card.ndefBase64 && !card.payloadText;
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
  const padX = 12;
  const padTop = 16;
  const padBottom = 24;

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
  if (!cardMenuOpen) return;
  cardMenuOpen = false;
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
  const card = cards.find((c) => c.id === cardMenuCardId);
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

el("cmenu-bg").addEventListener("click", () => {
  if (Date.now() - cardMenuOpenedAt < 160) return;
  const card = cards.find((c) => c.id === cardMenuCardId);
  closeCardMenu();
  if (!card) return;
  if (card.bgImage) {
    openBgEditorForCard(card.id);
  } else {
    pendingDirectBgCardId = card.id;
    bridge?.pickCardImage("create");
  }
});

function toggleCardPinned(cardId) {
  const card = cards.find((c) => c.id === cardId);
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
  const card = cards.find((c) => c.id === cardMenuCardId);
  closeCardMenu();
  if (card) requestDesktopShortcut(card);
});

el("edit-toggle-pin")?.addEventListener("click", () => {
  if (!editingCardId) return;
  toggleCardPinned(editingCardId);
  const c = cards.find((x) => x.id === editingCardId);
  if (c && el("edit-toggle-pin")) el("edit-toggle-pin").textContent = c.pinned ? "取消置顶" : "置顶卡片";
});

el("edit-pin-shortcut")?.addEventListener("click", () => {
  const card = cards.find((c) => c.id === editingCardId);
  if (card) requestDesktopShortcut(card);
});

el("edit-set-tile")?.addEventListener("click", () => {
  const card = cards.find((c) => c.id === editingCardId);
  if (!card || !card.ndefBase64) return;
  bridge?.setQuickTileCardId?.(card.id);
  if (el("edit-set-tile")) el("edit-set-tile").textContent = "已设为磁贴";
  showToast(`已将「${card.name}」设为控制中心快捷磁贴卡`, false);
});

el("cmenu-share").addEventListener("click", () => {
  if (Date.now() - cardMenuOpenedAt < 160) return;
  const card = cards.find((c) => c.id === cardMenuCardId);
  closeCardMenu();
  if (card) showShareQr(card);
});

el("cmenu-delete").addEventListener("click", () => {
  if (Date.now() - cardMenuOpenedAt < 160) return;
  const card = cards.find((c) => c.id === cardMenuCardId);
  closeCardMenu();
  if (!card) return;
  confirmTask("删除卡片", `确定删除「${card.name || "此卡片"}」吗？删除后无法恢复。`, "删除卡片", () => {
    deleteCardById(card.id);
  }, true);
});



el("edit-write-tag").addEventListener("click", () => {
  const card = cards.find((c) => c.id === editingCardId);
  if (!card || !card.ndefBase64) return;
  const cardId = card.id;
  if (focusCardId) stopAllEmulationAndCloseFocus();
  closeEditSheet(false);
  pendingStickerSync = null;
  selectedWriteSourceId = cardId;
  if (landscapeMedia.matches) {
    selectSplitTab("write", true, true);
  } else {
    selectTab("write", true, true);
  }
});

function toggleFocusBeacon() {
  const card = cards.find((c) => c.id === focusCardId);
  if (!card) return;
  if (!hwState.nfcEnabled && !transition) {
    showToast("请先开启系统 NFC", true);
    return;
  }
  const isDesiredThis = desiredEmulation.mode !== "off" && desiredEmulation.cardId === card.id;
  const isSettledActive = !transition && (card.id === hwState.activeHceId || card.id === hwState.activeRootCardId);
  if (isDesiredThis || isSettledActive) {
    hwState.lastApduStatus = "";
    if (inlineCardId === card.id) inlineCardId = "";
    focusAutoEmulate = false;
    emitHaptic(false);
    setDesiredEmulation("off");
    reconcileEmulation(card.id);
    return;
  }
  if (card.ndefBase64) {
    hwState.lastApduStatus = "";
    focusAutoEmulate = true;
    emitHaptic(false);
    setDesiredEmulation("hce", card.id);
    reconcileEmulation();
    return;
  }
  if (card.uid) {
    if (rootProbedOnce && !rootAvailable) {
      showToast("需要 Root 权限才能模拟物理卡号", true);
      return;
    }
    hwState.lastApduStatus = "";
    focusAutoEmulate = true;
    emitHaptic(false);
    setDesiredEmulation("root", card.id);
    reconcileEmulation();
  }
}

el("focus-beacon")?.addEventListener("click", toggleFocusBeacon);

el("edit-sim-uid").addEventListener("click", () => {
  const card = cards.find((c) => c.id === editingCardId);
  triggerCardUidSim(card, () => closeEditSheet(false));
});

el("edit-copy").addEventListener("click", () => {
  const card = cards.find((c) => c.id === editingCardId);
  if (!card) return;
  const text = [card.name, card.summary, card.uid ? `UID: ${card.uid}` : ""].filter(Boolean).join(" | ");
  bridge?.copyText(text);
  closeEditSheet(false);
});



// ---------------------------------------------------------------------------
// 12. Unified Settings Sheet (Appearance, NFC, Root Engine)
// ---------------------------------------------------------------------------
function setSettingsSheetOpen(open) {
  settingsSheetOpen = Boolean(open);
  el("settings-backdrop").classList.toggle("is-open", settingsSheetOpen);
  el("settings-backdrop").setAttribute("aria-hidden", String(!settingsSheetOpen));
  el("settings-sheet").classList.toggle("is-open", settingsSheetOpen);
  el("settings-sheet").setAttribute("aria-hidden", String(!settingsSheetOpen));
  el("settings-pill").setAttribute("aria-expanded", String(settingsSheetOpen));
  if (!open && detail !== null) openDetail(null, { skipReturn: true });
  if (settingsSheetOpen) {
    setTimeout(() => prewarmThemeDetailOnce(), 90);
  }
  syncBackInterceptor();
}

el("settings-pill").addEventListener("click", () => setSettingsSheetOpen(!settingsSheetOpen));
el("settings-backdrop").addEventListener("click", () => setSettingsSheetOpen(false));
el("settings-close").addEventListener("click", () => setSettingsSheetOpen(false));

function setRootStatus(msg, error = false) {
  const node = el("root-status");
  node.textContent = msg;
  node.dataset.error = String(error);
}

el("root-refresh").addEventListener("click", () => {
  triggerRootProbe(false);
});

el("conf-select").addEventListener("change", (e) => {
  bridge?.setPreferredConfigPath(e.target.value);
});

el("sync-sak").addEventListener("change", (e) => {
  bridge?.setSyncSak(e.target.checked);
});

el("restore-uid").addEventListener("click", () => {
  if (!hwState.nfcEnabled && !transition) return showToast("请先开启系统 NFC", true);
  confirmTask("还原系统 UID", "此操作会重启系统 NFC。", "继续", () => {
    inlineCardId = "";
    setDesiredEmulation("off");
    if (!transition) changeUid(null);
    else reconcileEmulation();
  });
});

el("copy-root-log").addEventListener("click", () => {
  bridge?.copyText(el("root-log").textContent || "");
  setRootStatus("已复制执行日志", false);
});

el("nfc-chip").onclick = () => bridge?.openNfcSettings();
el("open-nfc-settings").addEventListener("click", () => bridge?.openNfcSettings());

// ---------------------------------------------------------------------------
// 13. Native Events (Back, NFC Read, NFC Write, Image Picker, Root)
// ---------------------------------------------------------------------------
window.__vaultEvents = {
  onArchive: archiveResult,
  onBackPressed() {
    handleNativeBack();
  },

  onCardImagePicked(info) {
    if (pendingDirectBgCardId) {
      const cid = pendingDirectBgCardId;
      pendingDirectBgCardId = "";
      if (!info || info.cancelled) return;
      if (!info.ok || !info.fileName) {
        showToast("图片读取失败，请重试", true);
        return;
      }
      const existing = cards.find((c) => c.id === cid);
      if (!existing) {
        deleteImageIfUnused(info.fileName, cards, (f) => bridge?.deleteCardImage?.(f));
        return;
      }
      const prevImg = existing.bgImage && existing.bgImage !== info.fileName ? existing.bgImage : "";
      const ok = commitCards(
        (draft) => {
          const c = draft.find((item) => item.id === cid);
          if (!c) return draft;
          c.bgImage = info.fileName;
          if (!c.bgStyle) c.bgStyle = { ...DEFAULT_BG_STYLE };
          return draft;
        },
        { candidateImagesToClean: prevImg ? [prevImg] : [], errorMsg: "保存新背景图失败，已回滚" }
      );
      if (!ok) {
        cleanupOrphanBgImages({
          candidateFiles: [info.fileName],
          cards,
          deleteFn: (f) => bridge?.deleteCardImage?.(f),
        });
        return;
      }
      const updated = cards.find((c) => c.id === cid);
      renderWallet();
      renderWriteSources();
      if (updated && focusCardId === updated.id) renderFocusStage();
      if (updated && bgEditorOpen && bgEditorTarget === "card" && bgEditorCardId === updated.id) {
        el("bg-editor-img").src = bgUrlFor(updated.bgImage);
        syncBgEditorUi();
      } else if (updated) {
        openBgEditorForCard(updated.id);
      }
      return;
    }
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
      if (bgEditorOpen && bgEditorTarget === "edit") {
        el("bg-editor-img").src = bgUrlFor(editBgFile);
        syncBgEditorUi();
      } else if (editSheetOpen) {
        openBgEditor("edit");
      }
    } else {
      if (createBgFile) bridge?.deleteCardImage(createBgFile);
      createBgFile = info.fileName;
      renderCreateBgPreview();
    }
  },

  onHardwareStatus(state) {
    const prevHceId = hwState.activeHceId;
    const prevRootId = hwState.activeRootCardId;
    Object.assign(hwState, state);
    if (!hwState.writeMode) {
      writeSessionCtrl.markHardwareIdle(() => {
        updateWriteUi();
      }, 6000);
    }
    if (!transition && !emulationIntentDirty) {
      syncDesiredFromHardware();
    }
    if (!hwState.activeHceId && !hwState.activeRootCardId && !transition && desiredEmulation.mode === "off") {
      inlineCardId = "";
    } else if (hwState.activeHceId && hwState.activeHceId !== prevHceId && !focusCardId && !transition) {
      inlineCardId = hwState.activeHceId;
    }
    const nfcOn = Boolean(hwState.nfcSupported && hwState.nfcEnabled);
    settleTransition();
    paintAdapter();
    if (!nfcOn && task.open) dismissTask();
    if (hwState.deviceModel) el("dev-model").textContent = hwState.deviceModel;
    el("root-active-uid").textContent = hwState.activeRootUid || "系统默认";
    updateScanUi();
    updateWriteUi();
    if (prevHceId !== hwState.activeHceId || prevRootId !== hwState.activeRootCardId) {
      syncWalletBadges();
      if (focusCardId) renderFocusStage();
    }
  },

  onReaderUnavailable() {
    showToast("读写模式启动失败，请检查系统 NFC 后重试", true);
  },

  onIncomingTag(info) {
    if (task.open) { dismissTask(); return; }
    // External system tag discovery NEVER satisfies an active Lab clone/inspect tool
    if (proToolsCtrl?.isToolSheetOpen?.() || labCtrl?.isScanActive?.()) {
      showToast("当前工具等待中，已忽略外部系统标签唤起", false);
      return;
    }
    if (panel.open || editSheetOpen || focusCardId || hasReadFormContent()) {
      showToast("当前内容已保留，请结束编辑后再读取", true);
      return;
    }
    if (settingsSheetOpen) setSettingsSheetOpen(false);
    if (landscapeMedia.matches) selectSplitTab("read", false);
    else selectTab("read", false);
    window.scrollTo(0, 0);
    if (!info.uid && !info.hasNdef) return setFormStatus("未能读取，请点击开始读取并重新贴卡", true);
    window.__vaultEvents.onTagScanned(info);
    setFormStatus("已从系统打开标签，可预览并保存", false);
  },

  onTagScanned(info) {
    const scanSid = String(info?.scanSessionId || "");
    if (scanSid.startsWith("lab_scan_") || labCtrl?.isScanActive?.()) {
      if (typeof handleLabTagScanned === "function") handleLabTagScanned(info);
      return;
    }
    if (scanSid && activeReadScanSessionId && scanSid !== activeReadScanSessionId) {
      return;
    }
    activeReadScanSessionId = "";
    recordRead(info);
    if (hwState.scanMode) { try { bridge?.setScanMode?.(false); } catch (err) { logError("app", err); } }
    if (panel.open || task.open) return;
    applyScannedInfoToForm(info, false);
  },

  onTagWritten(res) {
    const resSid = String(res?.sessionId || "");
    // Strictly dispatch by sessionId ownership so callbacks NEVER cross between tools!
    if (resSid.startsWith("serial_")) {
      proToolsCtrl?.handleBatchSerialTagWritten?.(res);
      return;
    }
    if (resSid.startsWith("lab_lock_") || resSid.startsWith("lab_wipe_") || resSid.startsWith("lab_format_")) {
      if (typeof handleLabTagWritten === "function") handleLabTagWritten(res);
      return;
    }
    if (!resSid) {
      // Anonymous/legacy callback with no sessionId is rejected by all guarded write tools
      logError("write.unownedCallback", res?.label || "unknown");
      return;
    }

    const resolvedCb = writeSessionCtrl.resolveCallback(res);
    // Reject late/stale callbacks from previous sessions & duplicate opId deliveries BEFORE touching UI/counters!
    if (!resolvedCb.matched || resolvedCb.stale || resolvedCb.duplicate) {
      return;
    }

    const bar = el("write-result-bar");
    const radar = el("write-radar");
    const ok = Boolean(res?.ok);

    bar.hidden = false;
    bar.dataset.ok = String(ok);
    radar.classList.remove("is-success", "is-error");
    radar.classList.add(ok ? "is-success" : "is-error");

    el("write-count-badge").hidden = true;
    const isCardWrite = res?.label === "batch" || res?.label === "write";
    if (ok && !isCardWrite) {
      writeSessionCtrl.stop();
      el("write-result-msg").textContent = res.message;
    } else if (ok) {
      const writtenSourceId = resolvedCb.matched ? resolvedCb.session.sourceId : "";
      const writtenLabel = resolvedCb.matched ? resolvedCb.session.label : "";
      const writtenCard = writtenSourceId ? cards.find((c) => c.id === writtenSourceId) : null;
      if (writtenCard) {
        recordCardUsage(writtenCard.id);
        if (res.uid && typeof proToolsCtrl !== "undefined" && proToolsCtrl) {
          proToolsCtrl.recordStickerWrite(res.uid, writtenCard);
        }
      }
      const prefix = writtenLabel ? `「${writtenLabel}」` : "";
      if (res.label === "write") {
        // Single-shot targeted sync completed: clear pending target & stop session
        pendingStickerSync = null;
        writeSessionCtrl.stop();
        el("write-result-msg").textContent = `${prefix}${res.message}${res.uid ? ` · UID ${res.uid}` : ""}（已完成指定同步并停止）`;
        updateWriteUi();
      } else {
        writeSessionCount += 1;
        el("write-result-msg").textContent = `${prefix}${res.message}${res.uid ? ` · UID ${res.uid}` : ""}（可移开或继续贴下一张）`;
        el("write-count-badge").hidden = false;
        el("write-count-badge").textContent = `已写 ${writeSessionCount} 张`;
      }
    } else {
      if (res?.aborted || res?.label === "write" || res?.label === "batch") {
        writeSessionCtrl.stop();
        updateWriteUi();
      }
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
      if (focusCardId) renderFocusStage();
    }
  },

  onEmulationTapped() {
    const tappedId = hwState.activeHceId || focusCardId || inlineCardId;
    if (tappedId) recordCardUsage(tappedId);
    const beacon = el("focus-beacon");
    if (beacon) {
      beacon.classList.remove("is-tapped");
      void beacon.offsetWidth;
      beacon.classList.add("is-tapped");
    }
    const activeInline = hwState.activeHceId || inlineCardId || hwState.activeRootCardId;
    if (activeInline && !focusCardId) {
      triggerInlineTapFeedback(activeInline);
    }
    clearTimeout(window.__tapTimer);
    window.__tapTimer = setTimeout(() => {
      beacon?.classList.remove("is-tapped");
    }, 1450);
  },

  onRootProbe(info) {
    rootProbing = false;
    rootProbedOnce = true;
    const ok = Boolean(info.hasRoot);
    rootAvailable = ok;
    const btn = el("root-refresh");
    if (btn) {
      btn.disabled = false;
      btn.textContent = "重新检测";
    }
    const hint = el("root-menu-hint");
    if (hint) {
      hint.textContent = ok ? "Root 已授权" : "未 Root";
      hint.dataset.on = String(ok);
    }
    el("root-dot").dataset.on = String(ok);
    el("root-state").textContent = ok ? "已授权 (uid=0)" : "未授权";
    el("root-active-uid").textContent = info.activeRootUid || "系统默认";
    el("sync-sak").checked = Boolean(info.syncSak);
    if (el("sync-full-rf")) el("sync-full-rf").checked = Boolean(info.syncFullRf);
    el("root-log").textContent = info.log || "—";
    if (focusCardId) renderFocusStage();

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
    if (res?.log) el("root-log").textContent = res.log;
    if (transition) {
      transition.result = res;
      transition.label = "等待 NFC 恢复…";
      paintAdapter();
      settleTransition();
    } else {
      const rawMsg = res?.message || "操作结束";
      const isErr = !res?.ok;
      setRootStatus(rawMsg, isErr);
      if (isErr) {
        const logEl = el("root-log");
        if (logEl && !res?.log) logEl.textContent = `[${new Date().toLocaleTimeString()}] ${rawMsg}`;
        const shortLine = rawMsg.split(/\r?\n/)[0].trim();
        showToast(shortLine.length > 26 ? "Root 操作失败，详细日志见 NFC 工具" : `${shortLine}（日志见 NFC 工具）`, true);
      }
    }
    if (!rootProbedOnce || !res?.ok) {
      bridge?.probeRootAsync();
    }
  },

  onQrImage(res) {
    if (!res) return;
    if (res.error) {
      showToast(res.error, true);
      return;
    }
    if (res.code) {
      importShareCode(res.code);
    }
  },
};

// Card details, duplicate review, local scan log and document backup.
const vaultBody = el("vault-body");
let onDismiss = null;
let busy = false;
function node(tag,text,cls) {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent=text;
  if (cls) n.className=cls;
  return n;
}
function action(text,callback,cls="btn-soft") {
  const b=node("button",text,cls);
  b.type="button";
  b.onclick=callback;
  return b;
}
function closePanel() {
  if (busy) return;
  const cancel=onDismiss;
  onDismiss=null;
  panel.close();
  vaultBody.replaceChildren();
  cancel?.();
  syncBackInterceptor();
}
panel.oncancel=e=>{ e.preventDefault(); closePanel(); };
el("vault-close").onclick=closePanel;
bindDialogBackdropClose(panel, closePanel, () => !busy);
function sheet(title, cancel=null) {
  panel.classList.remove("is-facts");
  onDismiss=cancel;
  el("vault-title").textContent=title;
  vaultBody.replaceChildren();
  if (!panel.open) panel.showModal();
  panel.scrollTop=0;
  syncBackInterceptor();
}
const dateLabel=t=>t ? new Date(t).toLocaleString("zh-CN",{hour12:false}) : "未记录";
function row(key,value) {
  const r=node("div",undefined,"fact-row");
  r.append(node("span",key),node("b",value));
  return r;
}
function showFacts(c,back) {
  if (!c) return;
  sheet("卡片详情");
  panel.classList.add("is-facts");
  const facts=node("div",undefined,"fact-list");
  facts.append(
    row("名称", c.name),
    row("类型", kindLabel(c.kind)),
    row("卡号", isGlobalInfoHidden() ? "已隐藏" : (c.uid || "未记录")),
    ...(c.atqa || c.sak || c.ats ? [row("射频参数", [c.atqa ? `ATQA ${c.atqa}` : "", c.sak ? `SAK ${c.sak}` : "", c.ats ? `ATS ${c.ats}` : ""].filter(Boolean).join(" · "))] : []),
    row("使用统计", `已触发 ${Number(c.useCount) || 0} 次${c.lastUsedAt ? ` · 最近 ${new Date(c.lastUsedAt).toLocaleString("zh-CN", { hour12: false })}` : ""}`),
    ...(c.kind !== "uid" && c.summary ? [row("内容", isGlobalInfoHidden() ? "已隐藏" : c.summary)] : []),
    row("技术类型", c.techs || "未记录"),
    row("SAK / ATQA", `${c.sak || "—"} · ${c.atqa || "—"}`),
    row("NDEF 内容", c.ndefBase64 ? `${base64ByteLength(c.ndefBase64)} B · 可写入` : "无")
  );
  if (c.maxSize) facts.append(row("标签容量", `${c.maxSize} B · ${c.writable ? "可写" : "只读"}`));
  facts.append(row("保存时间", dateLabel(c.createdAt)));
  if (c.updatedAt) facts.append(row("最后修改", dateLabel(c.updatedAt)));
  vaultBody.append(facts);
  vaultBody.append(action("二维码分享", () => showShareQr(c, () => showFacts(c, back)), "btn-primary"));
  if (back) vaultBody.append(action("返回重复检测",back));
}
el("focus-info").onclick=()=>showFacts(cards.find(c=>c.id===focusCardId));
el("edit-info").onclick=()=>showFacts(cards.find(c=>c.id===editingCardId));

function saveCandidate(card, opts = {}) {
  const normalize=v=>(v||"").replace(/[: -]/g,"").toUpperCase();
  const uid=normalize(card.uid);
  const matches=cards.filter(c=>uid ? normalize(c.uid)===uid :
    !c.uid && card.ndefBase64 && c.ndefBase64===card.ndefBase64);
  function storeCandidate(old) {
    const encCheck = validateCardEncoding(card);
    if (!encCheck.ok) {
      if (panel.open) closePanel();
      return setFormStatus(encCheck.error, true);
    }
    const oldId = old?.id || "";
    const oldBg = old?.bgImage || "";
    const next = old
      ? {
          ...card,
          id: old.id,
          createdAt: old.createdAt,
          updatedAt: Date.now(),
          theme: old.theme,
          group: card.group || old.group || "",
          pattern: normalizeCardPattern(old.pattern),
          patternText: old.patternText || "",
          hideInfo: old.hideInfo || card.hideInfo,
          bgImage: card.bgImage || old.bgImage,
          bgStyle: card.bgImage ? (card.bgStyle || null) : (old.bgStyle || null),
        }
      : {
          ...card,
          pattern: card.pattern ? normalizeCardPattern(card.pattern) : getDefaultCardPattern(),
        };
    const candidateImagesToClean = oldBg && oldBg !== next.bgImage ? [oldBg] : [];
    const ok = commitCards(
      (draft) => (
        oldId
          ? draft.map((c) => (c.id === oldId
              ? {
                  ...next,
                  id: c.id,
                  createdAt: c.createdAt,
                  group: next.group || c.group || "",
                  pinned: Boolean(c.pinned),
                  useCount: Number(c.useCount) || 0,
                  lastUsedAt: Number(c.lastUsedAt) || 0,
                }
              : c))
          : [...draft, next]
      ),
      {
        candidateImagesToClean,
        errorMsg: "卡包保存失败，请检查可用空间",
      }
    );
    if (!ok) {
      if (panel.open) closePanel();
      return setFormStatus(
        cardsReadOnly ? "卡库数据读取异常，已进入只读保护并停止写入" : "卡包保存失败，请检查可用空间",
        true
      );
    }
    if (panel.open) closePanel();
    renderWallet();
    renderWriteSources();
    opts?.onSaved?.(next);
    if (!opts?.keepDraftIfRemember || !userSettings.rememberTemplateDraft) {
      clearCreateForm(false, false);
    }
    selectTab("cards");
    showToast(old ? "已更新卡片" : "已保存到卡包");
  }
  if (!matches.length) return storeCandidate();
  let index=0;
  function review() {
    const old=matches[index];
    const identical=(old.ndefBase64||"")===(card.ndefBase64||"");
    sheet(uid?"发现相同卡号":"发现相同内容");
    if (matches.length>1) {
      const choose=node("select");
      choose.setAttribute("aria-label","选择要核对的卡片");
      matches.forEach((m,i)=>choose.add(new Option((i+1)+" · "+m.name,String(i))));
      choose.selectedIndex=index;
      choose.onchange=()=>{index=choose.selectedIndex;review();};
      vaultBody.append(choose);
    }
    const text=!identical ? "NDEF 内容不同，更新会替换原内容。" :
      card.ndefBase64 ? "两张卡的 NDEF 内容相同。" : "两张卡均只记录了卡号。";
    const active=[hwState.activeRootCardId,hwState.activeHceId].includes(old.id);
    const update=action("更新已有卡片",()=>storeCandidate(old),identical?"btn-primary":"btn-soft");
    update.disabled=active;
    vaultBody.append(row("已有卡片",old.name),row("新名称",card.name),
      node("p",text+(active?" 请先停止模拟再更新。":" 更新保留原排序和卡色。"),"micro-note"),
      action("查看已有卡片",()=>showFacts(old,review),"vault-text"),
      action("另存为新卡片",()=>storeCandidate(null),identical?"btn-soft":"btn-primary"),update);
  }
  review();
}

const historyStore = createHistoryStore();
function paintCount() {
  const pill = el("history-count");
  if (pill) pill.textContent = historyStore.enabled ? (historyStore.entries.length + " 条") : "已暂停";
  renderInlineHistory();
}
function findExistingCardForScan(info) {
  const norm = (v) => (v || "").replace(/[: -]/g, "").toUpperCase();
  const uid = norm(info?.uid);
  if (uid) return cards.find((c) => norm(c.uid) === uid) || null;
  if (info?.ndefBase64) return cards.find((c) => !c.uid && c.ndefBase64 === info.ndefBase64) || null;
  return null;
}

function applyScannedInfoToForm(info, fromHistory = false) {
  if (!info) return;
  resetCreateFormInputs(true);
  scannedData = info;
  scannedWriteDismissed = false;
  scanPreviewCompact = false;
  syncReadHeroCard();

  const isTransitOrBank = Boolean(info.transitInfo?.ok);
  transitFormFilled = false;
  proToolsCtrl?.renderReadTransitCard?.(isTransitOrBank ? info.transitInfo : null);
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
    const asset = info.uid && typeof proToolsCtrl !== "undefined" && proToolsCtrl ? proToolsCtrl.lookupStickerAsset(info.uid, info) : null;
    if (asset && asset.card) {
      assetBar.hidden = false;
      if (asset.syncReason === "read_error") {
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
      assetBtn.hidden = !asset.outOfSync;
      assetBtn.onclick = () => {
        syncSticker(asset.card.id, {
          uid: info.uid || "",
          maxSize: Number(info.maxSize) || 0,
          writable: info.maxSize > 0 ? Boolean(info.writable) : null,
        });
      };
    } else {
      assetBar.hidden = true;
      assetBtn.hidden = true;
    }
  }

  const dup = findExistingCardForScan(info);
  const diagEl = el("scan-diag");
  if (diagEl) {
    const diagText = dup ? `卡包中已有相同卡片「${dup.name}」` : "";
    diagEl.textContent = diagText;
    diagEl.hidden = !diagText;
  }

  el("input-uid").value = info.uid || "";
  if (info.hasNdef) {
    if (info.kind === "url") { setKind("url", { keepExpandedPreview: true }); el("input-url").value = info.payloadText || ""; }
    else if (info.kind === "text") { setKind("text", { keepExpandedPreview: true }); el("input-text").value = info.payloadText || ""; }
    else if (info.kind === "wifi") { setKind("wifi", { keepExpandedPreview: true }); el("input-ssid").value = info.payloadText || ""; el("input-pass").value = info.wifiPass || ""; }
    else { setKind("url", { keepExpandedPreview: true }); }
  } else {
    setKind("uid", { keepExpandedPreview: true });
  }

  if (fromHistory || !el("card-name").value.trim()) {
    const uidPrefix = info.isM1
      ? "M1 门禁卡"
      : (info.isNtag && h?.chipFamily ? `${h.chipFamily.replace(/^NXP\s+/i, "")} 标签` : "门禁卡");
    el("card-name").value = info.hasNdef
      ? (info.kind === "wifi" ? (info.payloadText || nextAutoCardName("Wi-Fi 贴纸")) : nextAutoCardName("NFC 贴纸"))
      : nextAutoCardName(uidPrefix);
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

function waitArchive(message) {
  sheet(message);
  busy=true;
  el("vault-close").disabled=true;
  vaultBody.append(node("p","请在系统文件选择器中选择位置，处理期间请保持应用打开。","micro-note"));
}
function archiveResult(info) {
  busy=false;
  el("vault-close").disabled=false;
  onDismiss=null;
  const status=el("archive-status");
  if (info.add!==undefined) {
    sheet("恢复预览",()=>bridge.finishArchive(false));
    vaultBody.append(row("将新增",info.add+" 张"),row("已存在，跳过",info.skip+" 张"),
      node("p","按原顺序追加，不覆盖现有卡片。相同 ID 或名称、卡号和内容均一致时跳过。","micro-note"));
    if (info.add) {
      vaultBody.append(node("p",info.names.join("、")+(info.add>4?"…":""),"micro-note"),
        action("确认合并",()=>{waitArchive("正在恢复");bridge.finishArchive(true);},"btn-primary"));
    }
    vaultBody.append(action(info.add?"取消":"完成",closePanel));
    return;
  }
  closePanel();
  if (info.merged!==undefined) { loadCards();renderWallet();renderWriteSources(); }
  const skipBgNote = info.skippedImages > 0 ? `（跳过 ${info.skippedImages} 张缺失背景图）` : "";
  status.textContent=info.error || (info.cancel?"已取消":info.exported!==undefined?
    "已加密备份 "+info.exported+" 张卡片"+skipBgNote:"已恢复 "+info.merged+" 张卡片");
  if (!info.cancel) showToast(status.textContent,!!info.error);
}
function askPassword(exporting) {
  if (exporting && !cards.length) return showToast("卡包为空，暂无可备份的卡片");
  if (hwState.writeMode || transition) return showToast("请先结束当前操作");
  sheet(exporting?"加密备份":"从文件恢复");
  const form=node("form");
  const pass=node("input"),repeat=node("input"),err=node("p","","micro-note");
  for (const input of [pass,repeat]) {
    input.type="password";input.maxLength=128;input.required=true;
    input.autocomplete="off";
    input.placeholder=input===pass?"备份密码":"再次输入密码";
    input.setAttribute("aria-label",input.placeholder);
  }
  form.append(node("p",exporting?"设置至少 8 位密码，遗忘后无法找回。":"输入导出时设置的密码，然后选择 .nfcv 文件。","micro-note"),pass);
  if (exporting) form.append(repeat);
  const submit=node("button",exporting?"选择保存位置":"选择备份文件","btn-primary");
  submit.type="submit";
  form.append(err,submit);
  form.onsubmit=e=>{
    e.preventDefault();
    if (pass.value.length<8) {err.textContent="密码至少需要 8 位";return;}
    if (exporting && pass.value!==repeat.value) {err.textContent="两次密码不一致";return;}
    const secret=pass.value;
    form.reset();
    waitArchive("正在处理备份");
    try {bridge.openArchive(exporting,secret);}
    catch {archiveResult({error:"无法打开文件选择器"});}
  };
  vaultBody.append(form);
}
el("export-vault").onclick=()=>askPassword(true);
el("import-vault").onclick=()=>askPassword(false);

loadCards();
renderWallet();
setCreateSwatch(pickNextCardTheme());
renderCreateBgPreview();
updateScanUi();
renderWriteSources();
updateClearButtonState();
syncBackInterceptor();

if (userSettings.autoProbeRoot !== false) {
  setTimeout(() => {
    if (!rootProbedOnce) triggerRootProbe(true);
  }, 450);
}

// ---------------------------------------------------------------------------
// 12. UID BCC Calculator, Chip Diagnosis, URI Presets & Env Diagnostics
// ---------------------------------------------------------------------------
function computeUidMeta(raw) {
  const clean = String(raw || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase();
  if (!clean) return null;
  if (clean.length % 2 !== 0) return { valid: false, text: "UID 长度需为偶数位十六进制" };
  const bytes = [];
  for (let i = 0; i < clean.length; i += 2) bytes.push(parseInt(clean.slice(i, i + 2), 16));
  const len = bytes.length;
  if (len === 4) {
    const bcc = (bytes[0] ^ bytes[1] ^ bytes[2] ^ bytes[3]).toString(16).toUpperCase().padStart(2, "0");
    return { valid: true, len, bcc, text: `4 字节标准 UID · BCC 校验码 ${bcc}` };
  }
  if (len === 7 || len === 10) {
    return { valid: true, len, bcc: "", text: `${len} 字节扩展 UID（ISO 14443-A）` };
  }
  return { valid: false, text: `${len} 字节（常见标准为 4 / 7 字节）` };
}


function diagnoseScannedTag(info) {
  if (!info) return "";
  const parts = [];
  const max = Number(info.maxSize || 0);
  const techs = String(info.techs || "");
  if (max >= 850 && max <= 900) parts.push("疑似 NTAG216");
  else if (max >= 480 && max <= 520) parts.push("疑似 NTAG215");
  else if (max >= 130 && max <= 160) parts.push("疑似 NTAG213");
  else if (/MifareClassic/i.test(techs)) parts.push("MIFARE Classic 门禁/加密卡");
  else if (/IsoDep/i.test(techs)) parts.push("ISO-DEP (Type 4 / CPU 卡)");

  const uidMeta = computeUidMeta(info.uid);
  if (uidMeta?.bcc) parts.push(`BCC ${uidMeta.bcc}`);

  if (info.hasNdef) {
    parts.push(info.writable ? "支持 HCE 模拟与写贴纸" : "只读标签 · 可 HCE 模拟或克隆到可写贴纸");
  } else if (info.uid) {
    parts.push("无 NDEF · 仅支持 Root UID 模拟");
  }
  return parts.join(" · ");
}




el("copy-env-diag")?.addEventListener("click", () => {
  const report = [
    `NFCVault 环境诊断`,
    `设备: ${el("dev-model")?.textContent || hwState.deviceModel || "未知"}`,
    `系统 NFC: ${hwState.nfcSupported ? (hwState.nfcEnabled ? "已开启" : "未开启") : "不支持"}`,
    `纯被读模式: ${hwState.listenOnly ? "活跃" : "待机"}`,
    `Root 状态: ${el("root-state")?.textContent || "未检测"}`,
    `NFC 配置文件: ${el("conf-select")?.value || "无"}`,
    `当前静态 UID: ${el("root-active-uid")?.textContent || "系统默认"}`,
    `卡包数量: ${cards.length} 张`,
  ].join("\n");
  bridge?.copyText(report);
  showToast("已复制 NFC 环境诊断报告");
});

el("focus-close-btn")?.addEventListener("click", () => { stopAllEmulationAndCloseFocus(); });

/* ==========================================================================
   Offline QR Card Share & Import (nfcvault://c1/ & deflate-raw nfcvault://c2/)
   ========================================================================== */
function bytesToBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(b64u) {
  const pad = b64u.length % 4 ? "=".repeat(4 - (b64u.length % 4)) : "";
  const bin = atob(b64u.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function deflateRaw(bytes) {
  const cs = new CompressionStream("deflate-raw");
  const w = cs.writable.getWriter();
  w.write(bytes);
  w.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

async function inflateRaw(bytes) {
  const ds = new DecompressionStream("deflate-raw");
  const w = ds.writable.getWriter();
  w.write(bytes);
  w.close();
  return new Uint8Array(await new Response(ds.readable).arrayBuffer());
}

async function buildCardShareCode(card) {
  const payload = { n: String(card.name || "NFC 卡片").slice(0, 60) };
  if (card.theme) payload.t = card.theme;
  if (card.kind) payload.k = card.kind;
  if (card.uid) payload.u = card.uid;
  if (card.sak) payload.s = card.sak;
  if (card.atqa) payload.a = card.atqa;
  if (card.ndefBase64) {
    payload.d = card.ndefBase64;
  } else if (card.summary) {
    payload.m = String(card.summary).slice(0, 120);
  }
  if (card.hideInfo) payload.h = 1;
  const rawBytes = new TextEncoder().encode(JSON.stringify(payload));
  const plainCode = "nfcvault://c1/" + bytesToBase64Url(rawBytes);
  if (typeof CompressionStream === "function" && rawBytes.length > 90) {
    try {
      const zipped = await deflateRaw(rawBytes);
      const zipCode = "nfcvault://c2/" + bytesToBase64Url(zipped);
      if (zipCode.length < plainCode.length) return zipCode;
    } catch (err) { logError("app", err); }
  }
  return plainCode;
}

async function parseCardShareCode(raw) {
  const text = String(raw || "").trim();
  const match = text.match(/nfcvault:\/\/(c1|c2)\/([A-Za-z0-9_-]+)/);
  if (!match) throw new Error("未识别到有效的 NFCVault 分享码");
  const ver = match[1];
  const rawBytes = base64UrlToBytes(match[2]);
  const jsonBytes = ver === "c2" ? await inflateRaw(rawBytes) : rawBytes;
  const data = JSON.parse(new TextDecoder().decode(jsonBytes));
  if (!data || typeof data !== "object" || (!data.u && !data.d)) {
    throw new Error("分享码缺少卡号或 NDEF 数据");
  }
  const allowedThemes = ["copper", "obsidian", "sage", "glacier", "sand", "clay", "pearl"];
  const allowedKinds = ["url", "text", "wifi", "uid"];
  const kind = allowedKinds.includes(data.k) ? data.k : (data.d ? "text" : "uid");
  const uid = data.u ? String(data.u).replace(/[^0-9a-fA-F:]/g, "").toUpperCase() : "";
  const ndefBase64 = data.d ? String(data.d).trim() : "";
  let payloadText = "";
  let wifiPass = "";
  let summary = data.m ? String(data.m).slice(0, 240) : "";
  if (ndefBase64) {
    const info = describeCardNdef({ ndefBase64 });
    if (info) {
      payloadText = info.payloadText || "";
      wifiPass = info.wifiPass || "";
      if (!summary && info.summary) summary = info.summary;
    }
  }
  if (!summary) summary = kind === "uid" ? (uid ? `静态卡号 · ${uid}` : "导入卡片") : "导入卡片";
  return {
    id: (crypto?.randomUUID ? crypto.randomUUID() : ("qr-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8))),
    name: String(data.n || "导入的卡片").slice(0, 60),
    kind,
    theme: allowedThemes.includes(data.t) ? data.t : "glacier",
    uid,
    sak: data.s ? String(data.s).slice(0, 8) : "",
    atqa: data.a ? String(data.a).slice(0, 12) : "",
    ndefBase64,
    payloadText,
    wifiPass,
    summary,
    hideInfo: Boolean(data.h),
    createdAt: Date.now()
  };
}

function copyTextFallback(text) {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    });
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  document.execCommand("copy");
  ta.remove();
  return Promise.resolve();
}

async function showShareQr(card, backFn) {
  if (!card) return;
  let code = "";
  let svg = null;
  try {
    code = await buildCardShareCode(card);
    try { svg = renderQrSvg(code); } catch { svg = null; }
  } catch (err) {
    showToast(err?.message || "生成分享码失败");
    return;
  }
  sheet("二维码分享");
  const box = node("div", undefined, "qr-share-box");
  if (svg) {
    const frame = node("div", undefined, "qr-card-frame");
    frame.appendChild(svg);
    box.appendChild(frame);
  }
  const title = node("div", `${card.name} · ${kindLabel(card.kind)}`, "qr-meta-title");
  const note = node(
    "p",
    !svg
      ? "此卡片数据超过二维码上限，请点下方「复制分享码」发给对方导入"
      : (card.bgImage
          ? "含卡号或明文内容，请仅当面分享（不含自定义背景图）"
          : "含卡号或明文内容，请仅当面分享"),
    "qr-meta-note"
  );
  const actions = node("div", undefined, "qr-actions");
  actions.append(
    action("复制分享码", () => {
      copyTextFallback(code).then(() => showToast("已复制分享码"));
    }, "btn-primary"),
    action("返回", () => (backFn ? backFn() : closePanel()), "btn-soft")
  );
  box.append(title, note, actions);
  vaultBody.append(box);
}

async function importShareCode(raw) {
  try {
    const candidate = await parseCardShareCode(raw);
    if (!candidate.theme || !CARD_THEMES.includes(candidate.theme)) {
      candidate.theme = pickNextCardTheme();
    }
    if (candidate.kind === "wifi" && !candidate.wifiPass && candidate.ndefBase64) {
      try { candidate.wifiPass = bridge?.extractWifiPass?.(candidate.ndefBase64) || ""; } catch (err) { logError("app", err); }
    }
    if (detail === "6") openDetail(null);
    saveCandidate(candidate);
    return true;
  } catch (err) {
    showToast(err?.message || "分享码无效");
    return false;
  }
}

async function decodeQrFromImageFile(file) {
  if (!file) return;
  if (typeof window.BarcodeDetector === "function") {
    try {
      const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
      const bmp = await createImageBitmap(file);
      const codes = await detector.detect(bmp);
      bmp.close?.();
      if (codes && codes.length && codes[0].rawValue) {
        await importShareCode(codes[0].rawValue);
        return;
      }
      showToast("未在图片中识别到二维码");
      return;
    } catch (e) {
      showToast("图片识别失败，可改用粘贴分享码");
      return;
    }
  }
  showToast("当前 WebView 不支持图片识码，请粘贴分享码");
}

el("qr-file-input")?.addEventListener("change", (e) => {
  const f = e.target.files?.[0];
  e.target.value = "";
  if (f) decodeQrFromImageFile(f);
});

el("qr-scan-camera")?.addEventListener("click", () => {
  if (typeof bridge?.scanQrCode === "function") {
    bridge.scanQrCode();
  } else {
    showToast("当前环境不支持摄像头扫一扫，请改用相册选图或粘贴分享码", true);
  }
});

el("qr-pick-image")?.addEventListener("click", () => {
  if (typeof bridge?.pickQrImage === "function") {
    bridge.pickQrImage();
  } else {
    el("qr-file-input")?.click();
  }
});

el("qr-share-import")?.addEventListener("click", async () => {
  const ta = el("qr-share-input");
  const val = ta?.value?.trim() || "";
  if (!val) return showToast("请先粘贴分享码");
  const imported = await importShareCode(val);
  if (imported && ta) ta.value = "";
});
window.onQrCardScanned = (raw) => importShareCode(raw);

// ---------------------------------------------------------------------------
// Modular Controllers: Lab (#detail-5) & Sync/Security (AppLock, BgHCE, WebDAV)
// ---------------------------------------------------------------------------
labCtrl = createLabController({
  el,
  rootEl,
  showToast,
  confirmTask,
  commitCards,
  renderWallet,
  renderWriteSources,
  openDetail,
  lookupStickerAsset: (uid) => proToolsCtrl?.lookupStickerAsset?.(uid) || null,
  closeToolSheet: () => proToolsCtrl?.closeToolSheet?.(),
  shouldRememberTemplateDraft: () => Boolean(userSettings.rememberTemplateDraft),
  onInlineFormMutated: () => updateClearButtonState(),
  stopProTools: (silent) => proToolsCtrl?.stopProTools?.(silent),
  selectWriteWithCard(cardId) {
    pendingStickerSync = null;
    selectedWriteSourceId = cardId;
    renderWriteSources();
    if (landscapeMedia.matches) selectSplitTab("write", true, true);
    else selectTab("write", true, true);
  },
});

proToolsCtrl = createProToolsController({
  el,
  rootEl,
  showToast,
  confirmTask,
  getCards: () => cards,
  commitCards,
  renderWallet,
  renderWriteSources,
  openDetail,
  onFillTransitToForm(res, smartName) {
    if (!res || !res.uid) return;
    transitFormFilled = true;
    setKind("uid", { keepExpandedPreview: true });
    el("input-uid").value = res.uid;
    el("card-name").value = smartName || res.cardName || "智能卡";
    syncUidFieldVisibility();
    updateClearButtonState();
    setFormStatus(`已填充「${el("card-name").value}」到表单，可保存至卡包`, false);
    showToast(`已填充「${el("card-name").value}」`, false);
    el("card-name")?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  },
  selectWriteWithCard(cardId) {
    pendingStickerSync = null;
    selectedWriteSourceId = cardId;
    renderWriteSources();
    if (landscapeMedia.matches) selectSplitTab("write", true, true);
    else selectTab("write", true, true);
  },
  syncSticker,
  triggerCardLocalById(cardId) {
    const c = cards.find((x) => x.id === cardId);
    if (c) triggerCardLocal(c);
  },
  stopLabTools: (silent) => labCtrl?.stopLabTools?.(silent),
  clearLabTemplateForm: (k) => labCtrl?.clearTemplateForm?.(k),
  clearLabInspectResult: () => labCtrl?.clearInspectResult?.(),
  shouldRememberTemplateDraft: () => Boolean(userSettings.rememberTemplateDraft),
  onInlineFormMutated: () => updateClearButtonState(),
  emitHaptic,
  syncBackInterceptor,
  syncPageScrollLock,
  dismissTask,
  stopWriteAndScanBeforeTools,
  onOpenRootStatus() {
    if (userSettings.autoProbeRoot !== false && !rootProbedOnce) {
      triggerRootProbe(false);
    }
  },
});

function getDistinctCardGroups() {
  const seen = new Set();
  const out = [];
  for (const c of cards) {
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
  if (walletFilterMode.startsWith("group:") && !groups.includes(walletFilterMode.slice(6))) {
    walletFilterMode = "all";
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
    const on = b.dataset.wfilter === walletFilterMode;
    b.classList.toggle("is-active", on);
    b.setAttribute("aria-pressed", String(on));
  }
}

function syncWalletSearchUi() {
  const bar = el("wallet-filter-bar");
  const btn = el("wallet-search-toggle");
  const hasFilter = Boolean(walletSearchQuery.trim() || walletFilterMode !== "all");
  if (bar) {
    bar.classList.toggle("is-open", walletSearchOpen);
    bar.setAttribute("aria-hidden", String(!walletSearchOpen));
  }
  if (btn) {
    btn.setAttribute("aria-expanded", String(walletSearchOpen));
    btn.classList.toggle("is-open", walletSearchOpen);
    btn.classList.toggle("has-filter", hasFilter);
    btn.classList.remove("is-active");
  }
  const pill = el("wallet-active-filter");
  const pillTxt = el("wallet-active-filter-text");
  if (pill && pillTxt) {
    const showPill = hasFilter && !walletSearchOpen;
    pill.hidden = !showPill;
    if (showPill) {
      const parts = [];
      if (walletFilterMode.startsWith("group:")) parts.push(`分组 #${walletFilterMode.slice(6)}`);
      else if (walletFilterMode === "pinned") parts.push("置顶");
      else if (walletFilterMode === "ndef") parts.push("贴纸");
      else if (walletFilterMode === "uid") parts.push("门禁/UID");
      if (walletSearchQuery.trim()) parts.push(`关键词「${walletSearchQuery.trim()}」`);
      pillTxt.textContent = `当前筛选：${parts.join(" · ")}`;
    }
  }
}

el("wallet-active-filter-clear")?.addEventListener("click", () => {
  walletSearchQuery = "";
  walletFilterMode = "all";
  if (el("wallet-search")) el("wallet-search").value = "";
  if (el("wallet-search-clear")) el("wallet-search-clear").hidden = true;
  renderWalletFilterChips();
  syncWalletSearchUi();
  renderWallet();
});

el("wallet-search-toggle")?.addEventListener("click", (e) => {
  walletSearchOpen = !walletSearchOpen;
  e.currentTarget?.blur?.();
  if (!walletSearchOpen) el("wallet-search")?.blur?.();
  emitHaptic(false);
  syncWalletSearchUi();
});

el("edit-open-multi")?.addEventListener("click", () => {
  const card = cards.find((c) => c.id === editingCardId);
  if (!card) return;
  closeEditSheet(false);
  proToolsCtrl?.openMultiEditorForCard?.(card);
});

el("wallet-search")?.addEventListener("input", (e) => {
  walletSearchQuery = e.target.value || "";
  if (el("wallet-search-clear")) el("wallet-search-clear").hidden = !walletSearchQuery;
  syncWalletSearchUi();
  renderWallet();
});
el("wallet-search-clear")?.addEventListener("click", () => {
  walletSearchQuery = "";
  if (el("wallet-search")) el("wallet-search").value = "";
  if (el("wallet-search-clear")) el("wallet-search-clear").hidden = true;
  syncWalletSearchUi();
  renderWallet();
});
el("wallet-filter-chips")?.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-wfilter]");
  if (!btn) return;
  walletFilterMode = btn.dataset.wfilter || "all";
  for (const b of el("wallet-filter-chips").querySelectorAll("button[data-wfilter]")) {
    const on = b.dataset.wfilter === walletFilterMode;
    b.classList.toggle("is-active", on);
    b.setAttribute("aria-pressed", String(on));
  }
  emitHaptic(false);
  syncWalletSearchUi();
  renderWallet();
});

el("edit-duplicate")?.addEventListener("click", () => {
  const src = cards.find((c) => c.id === editingCardId);
  if (!src) return;
  const copy = {
    ...src,
    id: "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name: `${(src.name || "卡片").slice(0, 26)} (副本)`,
    bgStyle: src.bgStyle ? { ...src.bgStyle } : null,
    useCount: 0,
    lastUsedAt: 0,
    pinned: false,
    createdAt: Date.now(),
  };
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

el("scan-ctx-m1")?.addEventListener("click", () => {
  proToolsCtrl?.openToolSheet?.("m1");
});
el("scan-ctx-ntag-pwd")?.addEventListener("click", () => {
  proToolsCtrl?.openToolSheet?.("ntag-pwd");
});
el("scan-ctx-ntag-pages")?.addEventListener("click", () => {
  proToolsCtrl?.openToolSheet?.("geek-ntag");
});

function stopProTools(silent = false) {
  return proToolsCtrl?.stopProTools?.(silent);
}

window.__vaultEvents.onShortcutAction = (info) => {
  const card = cards.find((c) => c.id === info?.cardId);
  if (!card) return;
  if (info.mode === "hce") {
    selectTab("cards", false);
    startEmulatingCard(card);
  } else {
    recordCardUsage(card.id);
    showToast(`已通过桌面快捷方式触发「${card.name}」`, false);
  }
};

function stopLabTools(silent = false) {
  return labCtrl?.stopLabTools?.(silent);
}
function handleLabTagScanned(info) {
  return labCtrl?.handleLabTagScanned?.(info) || false;
}
function handleLabTagWritten(res) {
  return labCtrl?.handleLabTagWritten?.(res) || false;
}

syncBackInterceptor();

syncCtrl = initSyncAndSecurity({
  el,
  showToast,
  sheet,
  row,
  node,
  action,
  vaultBody,
  closePanel,
  reloadCards: loadCards,
  renderWallet,
  renderWriteSources,
  syncWalletEmulationBadges: () => syncWalletBadges(),
  renderFocusStage,
  stopAllEmulationAndCloseFocus,
  getFocusCardId: () => focusCardId,
  clearInlineEmulation: (includeRoot = false) => {
    if (includeRoot || (!hwState.activeRootCardId && desiredEmulation.mode !== "root")) {
      inlineCardId = "";
    }
  },
  onExternalHceStopped: (includeRoot = false) => {
    clearPendingRootSwipe();
    if (includeRoot || desiredEmulation.mode === "hce") {
      focusAutoEmulate = false;
      desiredEmulation = { mode: "off", cardId: "" };
      emulationIntentDirty = false;
    }
    if (transition?.pendingHceCard) {
      transition.pendingHceCard = null;
    }
  },
  stopLabTools,
  isReadOnly: () => cardsReadOnly,
});

const DISCLAIMER_VERSION = "v1";
const DISCLAIMER_KEY = "nfcvault-disclaimer-version";
const GITHUB_REPO_URL = "https://github.com/qianci742624/NFCVault-Android";
const PRIVACY_DOC_URL = `${GITHUB_REPO_URL}/blob/main/PRIVACY.md`;

function switchLegalTab(tab = "disclaimer") {
  const isPrivacy = tab === "privacy";
  const discPane = el("legal-pane-disclaimer");
  const privPane = el("legal-pane-privacy");
  if (discPane) { discPane.hidden = isPrivacy; discPane.scrollTop = 0; }
  if (privPane) { privPane.hidden = !isPrivacy; privPane.scrollTop = 0; }
  const titleEl = el("disclaimer-title");
  if (titleEl) {
    titleEl.textContent = disclaimerMandatory
      ? "免责协议与隐私政策"
      : (isPrivacy ? "隐私政策" : "免责协议");
  }
  const seg = el("legal-seg");
  if (seg) {
    for (const b of seg.querySelectorAll("button[data-legal-tab]")) {
      const active = b.dataset.legalTab === (isPrivacy ? "privacy" : "disclaimer");
      b.classList.toggle("is-active", active);
      b.setAttribute("aria-pressed", String(active));
    }
  }
}

function openDisclaimerModal(mandatory, initialTab = "disclaimer") {
  disclaimerMandatory = Boolean(mandatory);
  disclaimerOpen = true;
  switchLegalTab(initialTab);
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
  } catch (err) {
    console.warn("[NFCVault:disclaimer.check]", err);
  }
  if (accepted !== DISCLAIMER_VERSION) {
    openDisclaimerModal(true, "disclaimer");
  }
}

(() => {
  const ghBtn = el("about-github");
  if (ghBtn) {
    ghBtn.addEventListener("click", () => {
      const opened = bridge?.openExternalUrl?.(GITHUB_REPO_URL);
      if (opened === false) {
        bridge?.copyText?.(GITHUB_REPO_URL);
        showToast("已复制 GitHub 仓库地址", false);
      } else if (opened === undefined) {
        window.open(GITHUB_REPO_URL, "_blank", "noopener");
      }
    });
  }

  el("about-disclaimer")?.addEventListener("click", () => openDisclaimerModal(false, "disclaimer"));
  el("about-privacy")?.addEventListener("click", () => openDisclaimerModal(false, "privacy"));
  el("legal-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-legal-tab]");
    if (!btn) return;
    emitHaptic(false);
    switchLegalTab(btn.dataset.legalTab);
  });

  el("disclaimer-accept")?.addEventListener("click", () => {
    try { bridge?.acceptDisclaimer?.(DISCLAIMER_VERSION); } catch (err) { console.warn("[NFCVault:disclaimer.bridge]", err); }
    try { localStorage.setItem(DISCLAIMER_KEY, DISCLAIMER_VERSION); } catch (err) { console.warn("[NFCVault:disclaimer.storage]", err); }
    disclaimerMandatory = false;
    closeDisclaimerModal();
    emitHaptic(false);
  });

  el("disclaimer-decline")?.addEventListener("click", () => {
    if (bridge?.exitApp) {
      bridge.exitApp();
    } else {
      showToast("不同意免责协议无法使用本应用", true);
    }
  });

  el("disclaimer-close")?.addEventListener("click", closeDisclaimerModal);
  el("disclaimer-backdrop")?.addEventListener("click", () => {
    if (!disclaimerMandatory) closeDisclaimerModal();
  });

  const verEl = el("about-version");
  if (verEl && bridge?.getAppVersion) {
    try {
      const v = String(bridge.getAppVersion() || "").trim();
      if (v) verEl.textContent = v.startsWith("v") ? v : "v" + v;
    } catch (err) { console.warn("[NFCVault:about.version]", err); }
  }

  checkFirstLaunchDisclaimer();
})();

// ---------------------------------------------------------------------------
// 16. Unified Custom Select Bottom Sheet (eliminates ugly native WebView select)
// ---------------------------------------------------------------------------
function syncCustomSelectButton(sel) {
  const rec = customSelectMap.get(sel);
  if (!rec) return;
  const { btn, labelEl } = rec;
  const chosen = sel.options[sel.selectedIndex] || sel.options[0];
  labelEl.textContent = chosen ? chosen.textContent.trim() : "请选择";
  btn.disabled = Boolean(sel.disabled);
  btn.hidden = Boolean(sel.hidden);
}

function closeSelectSheet() {
  const dlg = el("select-sheet");
  if (!selectSheetOpen && !dlg?.open) return;
  selectSheetOpen = false;
  if (activeCustomSelect) {
    const rec = customSelectMap.get(activeCustomSelect);
    rec?.btn?.setAttribute("aria-expanded", "false");
    activeCustomSelect = null;
  }
  if (dlg?.open) {
    try { dlg.close(); } catch (err) { console.warn("[NFCVault:select.close]", err); }
  }
  syncBackInterceptor();
}

function openSelectSheetFor(sel) {
  const dlg = el("select-sheet");
  const titleEl = el("select-sheet-title");
  const listEl = el("select-sheet-list");
  if (!dlg || !listEl || !sel || sel.disabled) return;

  // Blur any focused input first so IME hides cleanly behind the sheet
  if (document.activeElement && typeof document.activeElement.blur === "function") {
    document.activeElement.blur();
  }

  activeCustomSelect = sel;
  const rec = customSelectMap.get(sel);
  rec?.btn?.setAttribute("aria-expanded", "true");

  const labelText = sel.closest("label")?.querySelector("span")?.textContent?.trim()
    || sel.getAttribute("aria-label")
    || "请选择";
  if (titleEl) titleEl.textContent = labelText;

  listEl.replaceChildren();
  const opts = [...sel.options];
  let selectedRow = null;
  opts.forEach((opt, idx) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "select-opt-btn";
    row.setAttribute("role", "option");
    const isSel = idx === sel.selectedIndex;
    row.classList.toggle("is-selected", isSel);
    row.setAttribute("aria-selected", String(isSel));
    row.disabled = Boolean(opt.disabled);

    const txt = document.createElement("span");
    txt.className = "select-opt-text";
    txt.textContent = opt.textContent.trim();

    const ico = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    ico.setAttribute("class", "select-opt-check");
    ico.setAttribute("viewBox", "0 0 24 24");
    ico.setAttribute("fill", "none");
    ico.setAttribute("stroke", "currentColor");
    ico.setAttribute("stroke-width", "2.4");
    ico.setAttribute("stroke-linecap", "round");
    ico.setAttribute("stroke-linejoin", "round");
    ico.setAttribute("aria-hidden", "true");
    const p = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    p.setAttribute("points", "20 6 9 17 4 12");
    ico.append(p);

    row.append(txt, ico);
    row.addEventListener("click", () => {
      if (sel.selectedIndex !== idx) {
        sel.selectedIndex = idx;
        sel.value = opt.value;
        syncCustomSelectButton(sel);
        sel.dispatchEvent(new Event("change", { bubbles: true }));
      } else {
        syncCustomSelectButton(sel);
      }
      emitHaptic(false);
      closeSelectSheet();
    });
    if (isSel) selectedRow = row;
    listEl.append(row);
  });

  selectSheetOpen = true;
  if (!dlg.open) {
    try { dlg.showModal(); } catch (err) { console.warn("[NFCVault:select.open]", err); }
  }
  syncBackInterceptor();
  emitHaptic(false);
  if (selectedRow) {
    requestAnimationFrame(() => selectedRow.scrollIntoView({ block: "nearest" }));
  }
}

function enhanceSelectElement(sel) {
  if (!sel || sel.tagName !== "SELECT" || customSelectMap.has(sel)) return;
  sel.classList.add("is-custom-select");

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "custom-select-btn";
  btn.setAttribute("aria-haspopup", "listbox");
  btn.setAttribute("aria-expanded", "false");

  const labelEl = document.createElement("span");
  labelEl.className = "custom-select-label";

  const chev = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  chev.setAttribute("class", "custom-select-chev");
  chev.setAttribute("viewBox", "0 0 24 24");
  chev.setAttribute("fill", "none");
  chev.setAttribute("stroke", "currentColor");
  chev.setAttribute("stroke-width", "2");
  chev.setAttribute("stroke-linecap", "round");
  chev.setAttribute("stroke-linejoin", "round");
  chev.setAttribute("aria-hidden", "true");
  const poly = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
  poly.setAttribute("points", "6 9 12 15 18 9");
  chev.append(poly);

  btn.append(labelEl, chev);
  sel.insertAdjacentElement("afterend", btn);

  const rec = { btn, labelEl };
  customSelectMap.set(sel, rec);
  syncCustomSelectButton(sel);

  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    openSelectSheetFor(sel);
  });
  sel.addEventListener("change", () => syncCustomSelectButton(sel));

  const optObserver = new MutationObserver(() => syncCustomSelectButton(sel));
  optObserver.observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "hidden", "selected"] });
}

function upgradeAllSelects(rootNode = document) {
  if (!rootNode) return;
  if (rootNode.tagName === "SELECT") {
    enhanceSelectElement(rootNode);
    return;
  }
  if (typeof rootNode.querySelectorAll === "function") {
    rootNode.querySelectorAll("select").forEach(enhanceSelectElement);
  }
}

(() => {
  const dlg = el("select-sheet");
  el("select-sheet-close")?.addEventListener("click", closeSelectSheet);
  dlg?.addEventListener("click", (e) => {
    if (e.target === dlg) closeSelectSheet();
  });
  dlg?.addEventListener("cancel", (e) => {
    e.preventDefault();
    closeSelectSheet();
  });
  upgradeAllSelects(document);
  const domSelObserver = new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType === 1) upgradeAllSelects(n);
      }
    }
  });
  domSelObserver.observe(document.body, { childList: true, subtree: true });
})();

(() => {
  let readyNotified = false;
  const finishBoot = () => {
    if (readyNotified) return;
    readyNotified = true;
    try {
      bridge?.onAppReady?.();
    } catch (err) {
      logError("onAppReady", err);
    }
    rootEl.classList.remove("is-booting");
  };
  requestAnimationFrame(finishBoot);
  setTimeout(finishBoot, 120);
})();
