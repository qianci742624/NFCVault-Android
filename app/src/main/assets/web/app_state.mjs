/**
 * app_state.mjs — Centralized mutable application state container & pure card/NDEF/UID helpers.
 * Unidirectional DAG Level 1: imports ONLY ./nfc.mjs.
 */
import { bridge } from "./nfc.mjs";

export const THEME_KEY = "nfcvault-theme";
export const SETTINGS_KEY = "nfcvault-settings-v1";

export const CARD_THEMES = ["copper", "glacier", "sage", "sand", "obsidian", "clay", "pearl"];
export const THEME_FAMILY = {
  copper: "warm",
  clay: "warm",
  sand: "light",
  pearl: "light",
  obsidian: "dark",
  glacier: "cool",
  sage: "green",
};

export function pickNextCardTheme(list = []) {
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

export function nextAutoCardName(base, cards = []) {
  const used = new Set(cards.map((c) => (c?.name || "").trim()));
  let n = 1;
  while (used.has(`${base}${n}`)) n += 1;
  return `${base}${n}`;
}

export const VALID_CARD_PATTERNS = new Set(["none", "chevron", "topo", "wave", "glyph"]);
export const CARD_THEME_HEX = {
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
export function isHexColor(v) {
  return /^#[0-9a-f]{6}$/i.test(String(v || "").trim());
}
export function isLightHex(hex) {
  if (!isHexColor(hex)) return false;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) > 0.56;
}
export function applyCardThemeVisual(elNode, theme) {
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
export function mixRgbHex(baseHex, inkHex, ratio) {
  const b = [1, 3, 5].map((i) => parseInt(baseHex.slice(i, i + 2), 16));
  const k = [1, 3, 5].map((i) => parseInt(inkHex.slice(i, i + 2), 16));
  const r = Math.round(b[0] * (1 - ratio) + k[0] * ratio);
  const g = Math.round(b[1] * (1 - ratio) + k[1] * ratio);
  const bl = Math.round(b[2] * (1 - ratio) + k[2] * ratio);
  return `rgb(${r},${g},${bl})`;
}
export function resolveCardGlyph(card) {
  const custom = [...String(card?.patternText || "").trim()].slice(0, 2).join("");
  if (custom) return custom;
  const first = [...String(card?.name || "").trim()][0];
  return first || "卡";
}
export function getGlyphBitmapUrl(glyph, theme, sameTone = false) {
  const darkUi = document.documentElement.dataset.effective === "dark";
  let baseHex = isHexColor(theme)
    ? theme.toLowerCase()
    : ((theme === "pearl" && darkUi) ? "#e2e1dc" : (CARD_THEME_HEX[theme] || "#32618c"));
  if (sameTone) {
    const b = [1, 3, 5].map((i) => Math.round(parseInt(baseHex.slice(i, i + 2), 16) * 0.91));
    baseHex = "#" + b.map((v) => v.toString(16).padStart(2, "0")).join("");
  }
  const isLight = isHexColor(theme) ? isLightHex(baseHex) : (theme === "pearl" || theme === "sand");
  const fontFam = getComputedStyle(document.documentElement).getPropertyValue("--font-sans").trim() || "sans-serif";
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
export const CARD_THEME_META = Object.freeze([
  { key: "copper", label: "赤铜金属", hex: "#b5633a" },
  { key: "obsidian", label: "曜石黑", hex: "#24262b" },
  { key: "sage", label: "鼠尾草绿", hex: "#2b6e5d" },
  { key: "glacier", label: "冰川蓝", hex: "#32618c" },
  { key: "alipay", label: "支付宝蓝", hex: "#1677ff" },
  { key: "sand", label: "香槟金", hex: "#e3d6bc" },
  { key: "clay", label: "赤陶棕", hex: "#915249" },
  { key: "pearl", label: "珍珠白", hex: "#e7e6e1" },
  { key: "wechat", label: "微信绿", hex: "#07c160" },
  { key: "crimson", label: "绯红", hex: "#d13b47" },
  { key: "indigo", label: "靛紫", hex: "#5856d6" },
  { key: "amber", label: "琥珀橙", hex: "#d97724" },
  { key: "teal", label: "湖青", hex: "#0f8f9e" },
]);
export const CARD_THEME_LABELS = Object.fromEntries(CARD_THEME_META.map((m) => [m.key, m.label]));
export function normalizeCardColor(v) {
  const raw = String(v || "").trim();
  if (!raw || raw === "auto") return "auto";
  if (Object.prototype.hasOwnProperty.call(CARD_THEME_HEX, raw)) return raw;
  if (isHexColor(raw)) return raw.toLowerCase();
  return "auto";
}
export function getDefaultCardColor() {
  if (typeof document === "undefined") return "auto";
  return normalizeCardColor(document.documentElement?.dataset?.defaultCardColor || "auto");
}
export function hasExplicitDefaultCardColor() {
  return getDefaultCardColor() !== "auto";
}
export function getDefaultCardTheme(list = []) {
  const pref = getDefaultCardColor();
  return pref !== "auto" ? pref : pickNextCardTheme(list);
}
export function normalizeCardPattern(v) {
  return VALID_CARD_PATTERNS.has(v) ? v : "none";
}
export function getDefaultCardPattern() {
  if (typeof document === "undefined") return "none";
  return normalizeCardPattern(document.documentElement?.dataset?.defaultCardPattern || "none");
}
export const DEFAULT_BG_STYLE = {
  opacity: 100,
  scale: 100,
  posX: 50,
  posY: 50,
  scrim: 35,
  blur: 0,
  ink: "auto",
  hideName: false,
};

export function normalizeBgStyle(raw) {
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

export function applyCardBgStyle(cardEl, imgEl, scrimEl, rawStyle, hasCustomBg) {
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
  // Auto ink: switch to dark text when image is heavily faded into the white veil with light top scrim
  const effectiveInk = st.ink === "auto"
    ? ((st.opacity <= 55 && st.scrim <= 20) ? "dark" : "light")
    : st.ink;
  cardEl.dataset.bgInk = effectiveInk;
  cardEl.classList.toggle("is-pure-image", st.hideName);
  // Blend translucent custom backgrounds into clean white (#ffffff) while preventing stack bleed
  if (st.opacity < 100) {
    cardEl.style.background = "#ffffff";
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


export function createAppState() {
  return {
    cards: [],
    cardsReadOnly: false,
    cardsCorruptRaw: "",
    cardsReadOnlyReason: "",

    currentTab: "cards",
    splitTab: "read",
    currentKind: "url",
    detail: null,
    settingsSheetOpen: false,
    editSheetOpen: false,
    bgEditorOpen: false,
    cardMenuOpen: false,
    disclaimerOpen: false,
    disclaimerMandatory: false,
    selectSheetOpen: false,
    colorPickerOpen: false,
    isPageScrollLocked: false,
    pendingTask: null,

    focusCardId: null,
    inlineCardId: "",
    transition: null,
    desiredEmulation: { mode: "off", cardId: "" },
    emulationIntentDirty: false,
    focusAutoEmulate: false,
    rootProbedOnce: false,
    rootAvailable: false,
    rootProbing: false,

    scannedData: null,
    transitFormFilled: false,
    selectedSwatch: "copper",
    createBgFile: "",
    createBgStyle: { ...DEFAULT_BG_STYLE },
    scanPreviewCompact: false,

    selectedWriteSourceId: "",
    writeSessionCount: 0,
    pendingStickerSync: null,
    writeDraft: null,
    scannedWriteDismissed: false,

    editingCardId: null,
    walletSearchQuery: "",
    walletFilterMode: "all",
    walletSearchOpen: false,

    userSettings: {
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
    },
  };
}

export function describeCardNdef(card) {
  if (!card?.ndefBase64 || typeof bridge?.describeNdef !== "function") return null;
  try {
    const raw = bridge.describeNdef(card.ndefBase64);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function repairCardPayloadFromNdef(card) {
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
  const rawPayload = String(info.payloadText || "");
  const infoPayload = ["wifi", "text"].includes(card.kind) ? rawPayload : rawPayload.trim();
  if (badPayload && infoPayload && infoPayload.toLowerCase() !== "android.com:pkg") {
    card.payloadText = infoPayload;
    changed = true;
  }
  if (badSummary && info.summary) { card.summary = info.summary; changed = true; }
  if (missingWifiPass && info.wifiPass) { card.wifiPass = info.wifiPass; changed = true; }
  return changed;
}

export function bgUrlFor(fileName) {
  return fileName ? `/card-bg/${encodeURIComponent(fileName)}` : "";
}

export function base64ByteLength(b64) {
  if (!b64) return 0;
  const clean = b64.replace(/=+$/, "");
  return Math.floor((clean.length * 3) / 4);
}

export function kindLabel(kind) {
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

export function normalizeBluetoothMac(raw) {
  const value = String(raw || "").trim();
  if (!/^[0-9a-fA-F]{2}(?:[ :-]?[0-9a-fA-F]{2}){5}$/.test(value)) return "";
  return value.replace(/[ :-]/g, "").toUpperCase();
}

export const ANDROID_PACKAGE_RE = /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)+$/;

export function isValidAndroidPackage(raw) {
  const value = String(raw || "").trim();
  return Boolean(value) && ANDROID_PACKAGE_RE.test(value);
}

export const BT_NAME_MAX_BYTES = 60;

export function validateBluetoothDeviceName(raw) {
  const name = String(raw || "").trim();
  const bytes = new TextEncoder().encode(name).length;
  if (bytes > BT_NAME_MAX_BYTES) {
    return {
      ok: false,
      name,
      bytes,
      error: `蓝牙设备名称过长（${bytes}/${BT_NAME_MAX_BYTES} 字节），请缩短后再保存`,
    };
  }
  return { ok: true, name, bytes, error: "" };
}

export function parseStrictHexBytes(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (!/^[0-9a-fA-F :-]+$/.test(trimmed)) return null;
  return trimmed.replace(/[ :-]/g, "").toUpperCase();
}

// Only preserve an existing eight-byte NDEF identifier, never relax manual UID entry.
export function normalizeTagUid(raw, original) {
  const value = String(raw || "").trim();
  if (value === original && /^[0-9a-fA-F]{2}(?:[ :-]?[0-9a-fA-F]{2}){7}$/.test(value)) {
    return { ok: true, uid: value.replace(/[ :-]/g, "").toUpperCase().match(/../g).join(":") };
  }
  return normalizeUidInput(value);
}

export function normalizeUidInput(raw) {
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return { ok: true, uid: "" };
  if (!/^[0-9A-F]{2}(?:[ :\-]?[0-9A-F]{2})*$/.test(trimmed)) {
    return { ok: false, error: "UID 只能填写十六进制字节，可用空格、冒号或短横线分隔" };
  }
  const clean = trimmed.replace(/[ :\-]/g, "");
  if (![8, 14, 20].includes(clean.length)) {
    return { ok: false, error: "UID 须为 4、7 或 10 字节（8、14 或 20 位十六进制）" };
  }
  return { ok: true, uid: clean.match(/.{2}/g).join(":") };
}

export function createWaveSvg() {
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

export function utf8ByteLength(str) {
  try {
    return new TextEncoder().encode(String(str || "")).length;
  } catch {
    return String(str || "").length * 2;
  }
}

export function normalizeTargetTagSnapshot(raw) {
  if (!raw || typeof raw !== "object") return null;
  const uid = String(raw.uid || "").trim();
  if (!uid) return null;
  const snap = { uid };
  const maxSize = Number(raw.maxSize) || 0;
  if (maxSize > 0) snap.maxSize = maxSize;
  if (typeof raw.writable === "boolean") snap.writable = raw.writable;
  return snap;
}

// Inspect complete, unchunked NDEF messages from Android. Never search payloads for type markers.
function readRecords(b64) {
  if (!b64) return [];
  try {
    const bin = atob(b64);
    const records = [];
    let p = 0;
    const byte = () => {
      if (p >= bin.length) throw new RangeError("Truncated NDEF");
      return bin.charCodeAt(p++);
    };
    while (p < bin.length) {
      const start = p;
      const flags = byte(), tnf = flags & 7;
      if (Boolean(flags & 0x80) !== (start === 0) || (flags & 0x20) || tnf >= 6) return [];
      const typeLen = byte();
      const size = flags & 0x10 ? byte() : byte() * 16777216 + byte() * 65536 + byte() * 256 + byte();
      const idLen = flags & 8 ? byte() : 0;
      const type = bin.slice(p, p + typeLen).toLowerCase();
      p += typeLen + idLen;
      if (size > bin.length - p) return [];
      const payload = bin.slice(p, p + size);
      p += size;
      if (Boolean(flags & 0x40) !== (p === bin.length)) return [];
      records.push({ tnf, type, payload, wire: bin.slice(start, p) });
    }
    return records;
  } catch {
    return [];
  }
}

const isVcard = r => r?.tnf === 2 && (r.type === "text/vcard" || r.type === "text/x-vcard");
const isAar = r => r?.tnf === 4 && r.type === "android.com:pkg";
const decodeText = bin => new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));

function readAar(records) {
  const value = records.find(isAar)?.payload || "";
  // Read-side tolerance allows hyphens and numeric-leading segments for legacy non-standard tags;
  // write-side forms enforce stricter ANDROID_PACKAGE_RE validation via isValidAndroidPackage.
  return /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)+$/i.test(value) ? value : "";
}

function readVcard(first) {
  if (!isVcard(first)) return null;
  return parseVcardFields(decodeText(first.payload));
}

// Only decode text escapes at the form boundary. Keep URI and NDEF bytes intact.
export function parseVcardFields(text) {
  const unescapeText = value => value.replace(/\\([\\,;])/g, "$1");
  const field = key => (text.match(new RegExp("^" + key + "(?:;[^:\\r\\n]*)?:([^\\r\\n]+)", "mi"))?.[1] || "").trim();
  return {
    name: unescapeText(field("FN")) || field("N").replace(/\\([\\,;])|;/g, "$1").trim(),
    phone: unescapeText(field("TEL")), email: unescapeText(field("EMAIL")), url: field("URL"),
  };
}

export function hasOnlyApplicationRecord(b64, pkg) {
  const cleanPkg = String(pkg || "").trim();
  const records = readRecords(b64);
  return Boolean(cleanPkg) && records.length === 1 && readAar(records) === cleanPkg;
}

export function extractAarFromNdefBase64(b64) { return readAar(readRecords(b64)); }
export function extractVcardFromNdefBase64(b64) { return readVcard(readRecords(b64)[0]); }

export function ndefChangeWarning(before, after) {
  if (!before || before === after) return "";
  const old = readRecords(before);
  const notes = [];
  if (old.length > 1) {
    const next = readRecords(after);
    if (old.length !== next.length || old.slice(1).some((r, i) => r.wire !== next[i + 1]?.wire)) {
      const extra = old.slice(1).some(isAar) ? "（含应用启动记录）" : "";
      notes.push(`原卡有 ${old.length} 条记录${extra}，继续会替换或丢弃附加记录。`);
    }
  }
  if (isVcard(old[0])) {
    notes.push("名片将按表单重新生成，只保留姓名、一个电话、邮箱和网址。公司、其他电话等信息会丢失。");
  }
  return notes.join(" ");
}

export function resolveEditableCardModel(card) {
  const sum = String(card.summary || "");
  const pay = String(card.payloadText || "");
  const records = readRecords(card.ndefBase64);
  const ndefAar = readAar(records);

  if (card.kind === "multi" || (Array.isArray(card.multiRecords) && card.multiRecords.length > 0)) {
    return { mode: "multi" };
  }

  if (card.kind === "auto" || (Array.isArray(card.autoSteps) && card.autoSteps.length > 0)) {
    const steps = Array.isArray(card.autoSteps)
      ? card.autoSteps.map((s) => ({
          type: String(s?.type || "toast"),
          value1: String(s?.value1 || ""),
          value2: String(s?.value2 || ""),
        }))
      : [];
    return { mode: "auto", autoSteps: steps };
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

  const parsedVc = readVcard(records[0]);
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
    // Intentionally require 3+ segments here to avoid misclassifying two-label text like "foo.bar" as an Android package.
    /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+){2,}$/.test(pay.trim())
  );
  if (card.kind === "url" || isLegacyAppRaw) {
    let aar = card.aarPkg || ndefAar || "";
    if (!aar && !card.ndefBase64) {
      // Legacy metadata-only cards used a standalone summary suffix.
      const am = sum.match(/(?:^|\s+·\s+)AAR:([a-zA-Z0-9._-]+)$/);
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

const BUILDER_MEDIA_SCHEME_RE = /^(?:orpheus|qqmusic|spotify|bilibili):/i;
const BUILDER_MEDIA_HOST_RE = /(?:^|\/\/)(?:[^/]*\.)?(?:music\.163\.com|163cn\.tv|y\.qq\.com|open\.spotify\.com|spotify\.link|bilibili\.com|b23\.tv)(?:[/?#]|$)/i;
const BUILDER_QUICK_APP_RE = /^(?:alipays?:\/\/platformapi\/startapp|weixin:\/\/scanqrcode|wechat:\/\/)/i;
const BUILDER_COMM_RE = /^(?:tel|sms|smsto):/i;
const KNOWN_BUILDER_KINDS = new Set([
  "url", "text", "wifi", "uid",
  "app-launch", "music-tpl", "car-nav", "bt-oob", "smart-home",
  "auto-task", "vcard", "quick-link", "move-car", "pay-link", "ice-card", "print-tag",
]);

/**
 * Resolves the Read-Page unified card builder kind/scene for an existing card so
 * editing opens directly on the exact same form used during creation.
 */
export function inferBuilderKindForCard(card, model = null) {
  const m = model || resolveEditableCardModel(card || {});
  const savedScene = String(card?.sceneKind || "").trim();
  if (savedScene && KNOWN_BUILDER_KINDS.has(savedScene)) {
    const modeCompatible =
      (m.mode === "url" && ["url", "app-launch", "music-tpl", "car-nav", "smart-home", "quick-link", "move-car", "pay-link"].includes(savedScene)) ||
      (m.mode === "text" && ["text", "print-tag", "ice-card"].includes(savedScene)) ||
      (m.mode === "wifi" && savedScene === "wifi") ||
      (m.mode === "uid" && savedScene === "uid") ||
      (m.mode === "bluetooth" && savedScene === "bt-oob") ||
      (m.mode === "vcard" && savedScene === "vcard") ||
      (m.mode === "auto" && savedScene === "auto-task") ||
      (m.mode === "multi" && savedScene === "ice-card");
    if (modeCompatible) return savedScene;
  }
  if (m.mode === "auto") return "auto-task";
  if (m.mode === "bluetooth") return "bt-oob";
  if (m.mode === "vcard") return "vcard";
  if (m.mode === "wifi") return "wifi";
  if (m.mode === "text") return "text";
  if (m.mode === "uid") return "uid";
  if (m.mode === "multi") return "__multi__";
  if (m.mode === "raw") return "__raw__";
  if (m.mode === "url") {
    const u = String(m.url || "").trim();
    const a = String(m.aarPkg || "").trim();
    if (u && BUILDER_COMM_RE.test(u)) return "move-car";
    if ((!u && a) || BUILDER_QUICK_APP_RE.test(u)) return "app-launch";
    if (u && (BUILDER_MEDIA_SCHEME_RE.test(u) || BUILDER_MEDIA_HOST_RE.test(u))) return "music-tpl";
    return "url";
  }
  return "__raw__";
}

export function computeUidMeta(raw) {
  const parsed = normalizeUidInput(String(raw || ""));
  if (!parsed.ok) return { valid: false, text: parsed.error };
  if (!parsed.uid) return null;
  const clean = parsed.uid.replace(/:/g, "");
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


export async function copyTextFallback(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch { /* Try the WebView fallback inside the active dialog. */ }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  const previous = document.activeElement;
  (document.querySelector("dialog[open]") || document.body).appendChild(ta);
  try {
    ta.select();
    if (!document.execCommand("copy")) throw new Error("复制失败");
  } finally {
    ta.remove();
    previous?.focus?.({ preventScroll: true });
  }
}

export function generateCardId(prefix = "c_") {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") {
    return `${prefix}${c.randomUUID().replace(/-/g, "")}`;
  }
  if (c && typeof c.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    c.getRandomValues(bytes);
    return prefix + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${prefix}${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function resolveShortcutActionOutcome(info, cardName = "") {
  const safeName = cardName || "NFC 贴纸";
  if (info?.mode === "hce") {
    return { action: "hce", recordUsage: false, toastText: "", isError: false };
  }
  if (info?.ok !== true) {
    return {
      action: "error",
      recordUsage: false,
      toastText: info?.message || `触发「${safeName}」失败`,
      isError: true,
    };
  }
  return {
    action: "trigger",
    recordUsage: true,
    toastText: info?.silent ? "" : (info?.message || `已通过桌面快捷方式触发「${safeName}」`),
    isError: false,
  };
}

export function findExistingCardForScan(info, cards = []) {
  const norm = (v) => (v || "").replace(/[: -]/g, "").toUpperCase();
  const uid = norm(info?.uid);
  if (uid) return cards.find((c) => norm(c.uid) === uid) || null;
  if (info?.ndefBase64) return cards.find((c) => !c.uid && c.ndefBase64 === info.ndefBase64) || null;
  return null;
}

/**
 * Reconciles an incoming scan/share candidate against an existing matched card during duplicate update.
 * Preserves local RF metadata on same-UID updates, and preserves richer local card models
 * (bluetooth, url+AAR, multi-record, pure-AAR) when NDEF bytes are identical.
 */
export function reconcileDuplicateCard(old, card) {
  const merged = { ...card };
  if (old.uid && card.uid) {
    for (const key of ["techs", "ats", "sak", "atqa"]) {
      if (!merged[key] && old[key]) merged[key] = old[key];
    }
    if (!merged.maxSize && old.maxSize) {
      merged.maxSize = old.maxSize;
      merged.writable = old.writable;
    }
  }
  if (!old.ndefBase64 || old.ndefBase64 !== card.ndefBase64) return merged;

  // A share can omit the name or contradict the local editor model even
  // though it carries the same OOB message. Keep the local address/name pair.
  if (old.kind === "bluetooth") {
    const local = normalizeBluetoothMac(old.btMac);
    const incoming = normalizeBluetoothMac(card.btMac);
    merged.kind = "bluetooth";
    // A nonempty record list overrides kind when picking an editor.
    merged.multiRecords = null;
    merged.incompleteMulti = false;
    if (local) {
      merged.btMac = old.btMac;
      merged.btName = old.btName || (local === incoming ? card.btName : "") || "";
      merged.payloadText = old.payloadText || old.btMac;
      merged.summary = old.summary || merged.summary;
    } else if (old.btName && !merged.btName) {
      merged.btName = old.btName;
    }
    return merged;
  }

  // The package in the actual AAR record takes priority over a share hint,
  // even when the local URL card lacked stored aarPkg or a share altered card.kind.
  const ndefAar = extractAarFromNdefBase64(old.ndefBase64);
  if (old.kind === "url" && (old.aarPkg || ndefAar)) {
    merged.kind = "url";
    merged.multiRecords = null;
    merged.incompleteMulti = false;
    merged.btMac = merged.btName = "";
    merged.aarPkg = ndefAar || old.aarPkg;
    merged.payloadText = old.payloadText || (merged.payloadText === "android.com:pkg" ? "" : merged.payloadText);
    if (old.summary) merged.summary = old.summary;
    return merged;
  }

  const records = readRecords(old.ndefBase64);
  const countOnTag = records.filter(record => !isAar(record)).length;

  // Prevent forged multiRecords on identical single-record NDEF bytes from hijacking
  // plain url, text, wifi, or vcard cards into the composite editor, while still allowing
  // a legitimate multi-record share to upgrade a multi-record tag previously scanned as one type.
  if (["url", "text", "wifi", "vcard"].includes(old.kind)) {
    const validMultiUpgrade = card.kind === "multi" && !card.incompleteMulti &&
      Array.isArray(card.multiRecords) && countOnTag > 1 &&
      card.multiRecords.length === countOnTag &&
      (readAar(records) || "") === (card.aarPkg || "");
    if (!validMultiUpgrade) {
      merged.kind = old.kind;
      merged.multiRecords = null;
      merged.incompleteMulti = false;
      merged.btMac = "";
      merged.btName = "";
      for (const key of ["payloadText", "summary", "wifiPass", "vcName", "vcPhone", "vcEmail", "vcUrl"]) {
        if (old[key] && !merged[key]) merged[key] = old[key];
      }
      if (old.kind === "url" && old.payloadText) merged.payloadText = old.payloadText;
      if (old.kind === "text" && old.payloadText) merged.payloadText = old.payloadText;
      if (old.kind === "wifi" && old.payloadText) merged.payloadText = old.payloadText;
      if (old.summary && (card.kind === "multi" || !merged.summary)) merged.summary = old.summary;
    }
    return merged;
  }

  // A reader may only report the first record. Keep the local multi-record editor model
  // for identical bytes unless the incoming composition adds missing rows.
  if (old.kind !== "multi" || old.incompleteMulti) return merged;
  const oldCount = Array.isArray(old.multiRecords) ? old.multiRecords.length : 0;
  const richer = card.kind === "multi" && !card.incompleteMulti &&
    Array.isArray(card.multiRecords) && card.multiRecords.length > oldCount &&
    card.multiRecords.length === countOnTag &&
    (readAar(records) || "") === (card.aarPkg || "");
  if ((oldCount && !richer) || (!oldCount && hasOnlyApplicationRecord(old.ndefBase64, old.aarPkg))) {
    for (const key of ["kind", "summary", "payloadText", "multiRecords", "aarPkg", "wifiPass"]) {
      merged[key] = old[key];
    }
    delete merged.incompleteMulti;
  }
  return merged;
}
