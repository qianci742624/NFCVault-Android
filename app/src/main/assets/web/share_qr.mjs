/**
 * share_qr.mjs — Offline QR Card Share & Import (nfcvault://c1/ & deflate-raw nfcvault://c2/).
 * Unidirectional DAG Level 2.
 */
import { renderQrSvg } from "./qr.mjs";
import { bridge } from "./nfc.mjs";
import { logError } from "./storage.mjs";
import {
  BT_NAME_MAX_BYTES,
  CARD_THEME_HEX,
  copyTextFallback,
  describeCardNdef,
  generateCardId,
  getDefaultCardTheme,
  isHexColor,
  isValidAndroidPackage,
  kindLabel,
  normalizeCardPattern,
  normalizeBluetoothMac,
  normalizeTagUid,
} from "./app_state.mjs";

export const SHARE_QR_MAX_ENCODED_BYTES = 32 * 1024;
export const SHARE_QR_MAX_DECOMPRESSED_BYTES = 256 * 1024;
export const SHARE_QR_MAX_MULTI_RECORDS = 16;
export const SHARE_QR_ALLOWED_KINDS = Object.freeze([
  "url", "text", "wifi", "uid", "bluetooth", "vcard", "multi", "raw",
]);
export const SHARE_QR_ALLOWED_MULTI_TYPES = Object.freeze([
  "url", "text", "wifi", "bluetooth", "vcard", "tel", "sms", "mailto", "geo", "mime", "external",
]);

function truncateUtf8Bytes(raw, maxBytes) {
  const enc = new TextEncoder();
  let used = 0;
  let out = "";
  for (const ch of String(raw || "")) {
    const size = enc.encode(ch).length;
    if (used + size > maxBytes) break;
    used += size;
    out += ch;
  }
  return out;
}

export function isAllowedShareTheme(theme) {
  const t = String(theme || "").trim();
  if (!t) return false;
  return Boolean(Object.prototype.hasOwnProperty.call(CARD_THEME_HEX, t) || isHexColor(t));
}

export function bytesToBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(b64u) {
  const pad = b64u.length % 4 ? "=".repeat(4 - (b64u.length % 4)) : "";
  const bin = atob(b64u.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export async function deflateRaw(bytes) {
  const cs = new CompressionStream("deflate-raw");
  const w = cs.writable.getWriter();
  w.write(bytes);
  w.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

/**
 * Streaming bounded inflateRaw: defends against malicious high-ratio deflate-raw bombs
 * by canceling the DecompressionStream reader immediately if output exceeds maxOutputBytes.
 */
export async function inflateRawBounded(bytes, maxOutputBytes = SHARE_QR_MAX_DECOMPRESSED_BYTES) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error("分享码压缩数据为空");
  }
  if (bytes.length > SHARE_QR_MAX_ENCODED_BYTES) {
    throw new Error("分享码体积超过安全上限");
  }
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(bytes).then(() => writer.close()).catch(() => {});
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > maxOutputBytes) {
        try { await reader.cancel("decompressed_limit_exceeded"); } catch { /* stream already closed */ }
        try { await writer.abort("decompressed_limit_exceeded"); } catch { /* stream already aborted */ }
        throw new Error(`分享码解压体积超过 ${Math.round(maxOutputBytes / 1024)} KB 安全上限，已拦截`);
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* lock already released */ }
    await writePromise;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    out.set(ch, offset);
    offset += ch.byteLength;
  }
  return out;
}

// Keep editable fields intact. The byte limits and VaultArchive 16-row cap apply.
function shareRecords(rows, compact = false) {
  if (!Array.isArray(rows)) return null;
  if (rows.length > SHARE_QR_MAX_MULTI_RECORDS) {
    throw new Error(`复合记录数量超过 ${SHARE_QR_MAX_MULTI_RECORDS} 条上限，请改用备份迁移`);
  }
  return rows.map(row => {
    const type = String(row?.type || "").toLowerCase();
    if (!SHARE_QR_ALLOWED_MULTI_TYPES.includes(type)) throw new Error("复合记录类型不支持，请改用备份迁移");
    const rec = {
      type,
      value1: String(row.value1 ?? ""),
      value2: String(row.value2 ?? ""),
    };
    if (!compact || row.value3) rec.value3 = String(row.value3 ?? "");
    if (!compact || row.value4) rec.value4 = String(row.value4 ?? "");
    return rec;
  });
}

function shareUid(raw, kind, isExport = false) {
  const uid = String(raw ?? "").trim();
  if (kind !== "uid" && !uid) return "";
  const parsed = normalizeTagUid(uid, kind === "uid" ? null : uid);
  if (!parsed.ok || !parsed.uid) {
    throw new Error(isExport ? "卡片卡号格式无效，无法生成分享码" : "卡号格式无效，请检查分享码");
  }
  return parsed.uid;
}

function shareMac(value) {
  if (!value) return "";
  const mac = normalizeBluetoothMac(value);
  if (!mac) throw new Error("蓝牙地址格式无效");
  return mac.match(/../g).join(":");
}

const glyphText = text => [...String(text || "").trim()].slice(0, 2).join("");

export async function parseCardShareCodeRaw(raw, {
  describeNdefFn = describeCardNdef,
  maxDecompressedBytes = SHARE_QR_MAX_DECOMPRESSED_BYTES,
} = {}) {
  const text = String(raw || "").trim();
  const match = text.match(/nfcvault:\/\/(c1|c2)\/([A-Za-z0-9_-]+)/);
  if (!match) throw new Error("未识别到有效的 NFCVault 分享码");
  const ver = match[1];
  const maxEncodedChars = Math.ceil((SHARE_QR_MAX_ENCODED_BYTES * 4) / 3) + 4;
  if (match[2].length > maxEncodedChars) {
    throw new Error("分享码体积超过安全上限");
  }
  const rawBytes = base64UrlToBytes(match[2]);
  if (rawBytes.length > SHARE_QR_MAX_ENCODED_BYTES) {
    throw new Error("分享码体积超过安全上限");
  }
  const jsonBytes = ver === "c2" ? await inflateRawBounded(rawBytes, maxDecompressedBytes) : rawBytes;
  if (jsonBytes.length > maxDecompressedBytes) {
    throw new Error("分享码内容超过安全上限");
  }
  const data = JSON.parse(new TextDecoder().decode(jsonBytes));
  if (!data || typeof data !== "object" || (!data.u && !data.d)) {
    throw new Error("分享码缺少卡号或 NDEF 数据");
  }
  const kind = SHARE_QR_ALLOWED_KINDS.includes(data.k) ? data.k : (data.d ? "text" : "uid");
  const ndefBase64 = data.d ? String(data.d).trim() : "";
  let uid = "";
  try {
    uid = shareUid(data.u, kind);
  } catch (err) {
    // Keep 362's recovery rule for bad optional metadata on NDEF cards.
    if (kind === "uid" || !ndefBase64) throw err;
  }
  if (kind === "uid" && ndefBase64) throw new Error("纯 UID 分享码不能同时包含 NDEF 内容");
  if (kind !== "uid" && !ndefBase64) throw new Error("分享码缺少 NDEF 数据");
  const pattern = data.pattern == null ? undefined : normalizeCardPattern(data.pattern);
  let payloadText = "";
  let wifiPass = "";
  let summary = data.m ? String(data.m).slice(0, 240) : "";
  if (ndefBase64) {
    const info = typeof describeNdefFn === "function" ? describeNdefFn({ ndefBase64 }) : null;
    if (info) {
      payloadText = info.payloadText || "";
      wifiPass = info.wifiPass || "";
      if (!summary && info.summary) summary = info.summary;
    }
  }
  if (!summary) summary = kind === "uid" ? (uid ? `静态卡号 · ${uid}` : "导入卡片") : "导入卡片";
  const rawTheme = String(data.t || "").trim();
  const theme = isAllowedShareTheme(rawTheme)
    ? (isHexColor(rawTheme) ? rawTheme.toLowerCase() : rawTheme)
    : "glacier";
  const rawAar = data.p ? String(data.p).trim() : "";
  const aarPkg = isValidAndroidPackage(rawAar) ? rawAar : "";
  const cleanBtMac = Array.isArray(data.b) && data.b[0] ? normalizeBluetoothMac(data.b[0]) : "";
  const btMac = cleanBtMac ? cleanBtMac.replace(/(..)(?=.)/g, "$1:") : "";
  const btName = Array.isArray(data.b) && data.b[1]
    ? truncateUtf8Bytes(String(data.b[1]).trim(), BT_NAME_MAX_BYTES)
    : "";
  const rows = Array.isArray(data.r) ? data.r : [];
  if (rows.length > SHARE_QR_MAX_MULTI_RECORDS) {
    throw new Error(`分享码复合记录超过 ${SHARE_QR_MAX_MULTI_RECORDS} 条上限`);
  }
  const allowed = rows.filter(row => SHARE_QR_ALLOWED_MULTI_TYPES.includes(String(row?.type || "").toLowerCase()));
  const incomplete = allowed.length !== rows.length || data.incomplete === true;
  return {
    id: generateCardId(),
    name: String(data.n || "导入的卡片").slice(0, 60),
    kind,
    theme,
    pattern,
    patternText: pattern === "glyph" ? glyphText(data.patternText) : "",
    uid,
    sak: data.s ? String(data.s).slice(0, 8) : "",
    atqa: data.a ? String(data.a).slice(0, 12) : "",
    aarPkg,
    btMac,
    btName,
    multiRecords: allowed.length ? shareRecords(allowed) : null,
    ...(incomplete ? { incompleteMulti: true } : {}),
    ndefBase64,
    payloadText,
    wifiPass,
    summary,
    hideInfo: Boolean(data.h),
    createdAt: Date.now(),
  };
}

export function createShareQrController(ctx) {
  const {
    el,
    appState,
    showToast,
    sheet,
    node,
    action,
    vaultBody,
    closePanel,
    openDetail,
    saveCandidate,
  } = ctx;

  function setQrImportStatus(msg, isError = false) {
    const statusEl = el("qr-import-status");
    if (!statusEl) return;
    if (!msg) {
      statusEl.hidden = true;
      statusEl.textContent = "";
      statusEl.classList.remove("danger-text");
      return;
    }
    statusEl.hidden = false;
    statusEl.textContent = msg;
    statusEl.classList.toggle("danger-text", Boolean(isError));
  }

  async function buildCardShareCode(card) {
    if (card?.kind === "auto") {
      throw new Error("组合自动化任务包含本机步骤配置，请使用加密备份 (.nfcv) 迁移");
    }
    const payload = { n: String(card.name || "NFC 卡片").slice(0, 60) };
    if (card.theme) payload.t = card.theme;
    if (card.kind) payload.k = card.kind;
    if (card.pattern) {
      payload.pattern = normalizeCardPattern(card.pattern);
      if (payload.pattern === "glyph") payload.patternText = glyphText(card.patternText);
    }
    if (card.kind === "uid" && card.ndefBase64) throw new Error("卡片类型与内容不一致，请先核对卡片");
    const uid = shareUid(card.uid, card.kind, true);
    if (uid) payload.u = uid;
    if (card.kind !== "uid" && !card.ndefBase64) throw new Error("卡片缺少 NDEF 数据");
    if (card.sak) payload.s = card.sak;
    if (card.atqa) payload.a = card.atqa;
    if (card.incompleteMulti) payload.incomplete = true;
    if (card.aarPkg) {
      if (!isValidAndroidPackage(card.aarPkg)) throw new Error("应用包名格式有误");
      payload.p = String(card.aarPkg).trim();
    }
    if (card.kind === "bluetooth" && (card.btMac || card.btName)) {
      payload.b = [shareMac(card.btMac), String(card.btName || "").trim()];
    }
    if (Array.isArray(card.multiRecords) && card.multiRecords.length) {
      payload.r = shareRecords(card.multiRecords, true);
    }
    if (card.ndefBase64) {
      payload.d = card.ndefBase64;
    } else if (card.summary) {
      payload.m = String(card.summary).slice(0, 120);
    }
    if (card.hideInfo) payload.h = 1;
    const rawBytes = new TextEncoder().encode(JSON.stringify(payload));
    const tooLarge = "内容超出分享码容量，请改用备份迁移";
    if (rawBytes.length > SHARE_QR_MAX_DECOMPRESSED_BYTES) throw new Error(tooLarge);
    const plainCode = "nfcvault://c1/" + bytesToBase64Url(rawBytes);
    if (typeof CompressionStream === "function" && rawBytes.length > 90) {
      try {
        const zipped = await deflateRaw(rawBytes);
        const zipCode = "nfcvault://c2/" + bytesToBase64Url(zipped);
        if (zipped.length <= SHARE_QR_MAX_ENCODED_BYTES && zipCode.length < plainCode.length) return zipCode;
      } catch (err) { logError("app", err); }
    }
    if (rawBytes.length > SHARE_QR_MAX_ENCODED_BYTES) throw new Error(tooLarge);
    return plainCode;
  }

  async function parseCardShareCode(raw) {
    return parseCardShareCodeRaw(raw, {
      describeNdefFn(card) {
        if (typeof bridge?.describeNdef !== "function") {
          throw new Error("当前环境无法校验 NDEF，请在应用内导入");
        }
        const info = describeCardNdef(card);
        if (!info || typeof info.kind !== "string" || !info.kind) {
          throw new Error("分享码中的 NDEF 无法解析，未保存，请重新获取分享码");
        }
        return info;
      },
    });
  }

  async function showShareQr(card, backFn) {
    if (!card) return;
    let code = "";
    let svg = null;
    try {
      code = await buildCardShareCode(card);
      try { svg = renderQrSvg(code); } catch { svg = null; }
    } catch (err) {
      showToast(err?.message || "生成分享码失败", true);
      return;
    }
    sheet("二维码分享");
    const box = node("div", undefined, "qr-share-box");
    if (svg) {
      const frame = node("div", undefined, "qr-card-frame");
      frame.appendChild(svg);
      box.append(frame);
    } else {
      box.append(node("p", "该卡片内容较长，请点下方复制分享码发给对方粘贴导入。", "micro-note"));
    }
    const title = node("div", `${card.name || "NFC 卡片"} · ${kindLabel(card.kind)}`, "qr-meta-title");
    const note = node(
      "p",
      "对方在「设置 → 导入分享卡片」扫码或粘贴即可离线导入。" +
        (card.kind === "wifi"
          ? "包含 Wi-Fi 密码，请仅分享给信任对象"
          : "含卡号或明文内容，请仅当面分享"),
      "qr-meta-note"
    );
    const actions = node("div", undefined, "qr-actions");
    const copyBtn = action("复制分享码", () => {
      copyTextFallback(code).then(() => {
        copyBtn.textContent = "已复制分享码";
        showToast("已复制分享码");
        setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = "复制分享码"; }, 1600);
      }).catch(() => {
        copyBtn.textContent = "复制分享码";
        showToast("复制失败，请重试或检查剪贴板权限", true);
      });
    }, "btn-primary");
    actions.append(
      copyBtn,
      action("返回", () => (backFn ? backFn() : closePanel()), "btn-soft")
    );
    box.append(title, note, actions);
    vaultBody.append(box);
  }

  let parsingShare = false;
  async function importShareCode(raw, input = null) {
    if (parsingShare) return;
    parsingShare = true;
    const reportError = msg => {
      setQrImportStatus(msg, true);
      showToast(msg, true);
    };
    try {
      const candidate = await parseCardShareCode(raw);
      if (!candidate.theme || !isAllowedShareTheme(candidate.theme)) {
        candidate.theme = getDefaultCardTheme(appState.cards);
      }
      if (candidate.kind === "wifi" && !candidate.wifiPass && candidate.ndefBase64) {
        try { candidate.wifiPass = bridge?.extractWifiPass?.(candidate.ndefBase64) || ""; } catch (err) { logError("app", err); }
      }
      setQrImportStatus("", false);
      saveCandidate(candidate, {
        preserveReadForm: true,
        onSaveError: reportError,
        onSaved() {
          if (input && input.value.trim() === raw) input.value = "";
          if (appState.detail === "6") openDetail(null);
        },
      });
    } catch (err) {
      reportError(err?.message || "分享码无效");
    } finally {
      parsingShare = false;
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
        setQrImportStatus("未在图片中识别到二维码", true);
        showToast("未在图片中识别到二维码", true);
        return;
      } catch (e) {
        setQrImportStatus("图片识别失败，可改用粘贴分享码", true);
        showToast("图片识别失败，可改用粘贴分享码", true);
        return;
      }
    }
    setQrImportStatus("当前浏览器不支持相册识码，请使用粘贴分享码导入", true);
    showToast("当前浏览器不支持相册识码，请使用粘贴分享码导入", true);
  }

  el("qr-file-input")?.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) decodeQrFromImageFile(file);
  });

  el("qr-scan-camera")?.addEventListener("click", () => {
    setQrImportStatus("", false);
    if (typeof bridge?.scanQrCode === "function") {
      bridge.scanQrCode();
    } else {
      setQrImportStatus("当前环境不支持摄像头扫码，请从相册选图或粘贴分享码", true);
      showToast("当前环境不支持摄像头扫码，请从相册选图或粘贴分享码", true);
    }
  });

  el("qr-pick-image")?.addEventListener("click", () => {
    setQrImportStatus("", false);
    if (typeof bridge?.pickQrImage === "function") {
      bridge.pickQrImage();
    } else {
      el("qr-file-input")?.click();
    }
  });

  el("qr-share-import")?.addEventListener("click", async () => {
    const ta = el("qr-share-input");
    const val = ta?.value?.trim() || "";
    if (!val) {
      setQrImportStatus("请先粘贴分享码", true);
      return showToast("请先粘贴分享码", true);
    }
    await importShareCode(val, ta);
  });

  return {
    buildCardShareCode,
    parseCardShareCode,
    showShareQr,
    importShareCode,
    decodeQrFromImageFile,
    setQrImportStatus,
  };
}
