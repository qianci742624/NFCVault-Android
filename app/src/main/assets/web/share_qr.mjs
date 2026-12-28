/**
 * share_qr.mjs — Offline QR Card Share & Import (nfcvault://c1/ & deflate-raw nfcvault://c2/).
 * Unidirectional DAG Level 2.
 */
import { renderQrSvg } from "./qr.mjs";
import { bridge } from "./nfc.mjs";
import { logError } from "./storage.mjs";
import {
  CARD_THEMES,
  copyTextFallback,
  describeCardNdef,
  kindLabel,
  pickNextCardTheme,
} from "./app_state.mjs";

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
        candidate.theme = pickNextCardTheme(appState.cards);
      }
      if (candidate.kind === "wifi" && !candidate.wifiPass && candidate.ndefBase64) {
        try { candidate.wifiPass = bridge?.extractWifiPass?.(candidate.ndefBase64) || ""; } catch (err) { logError("app", err); }
      }
      if (appState.detail === "6") openDetail(null);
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

  return {
    buildCardShareCode,
    parseCardShareCode,
    showShareQr,
    importShareCode,
    decodeQrFromImageFile,
  };
}
