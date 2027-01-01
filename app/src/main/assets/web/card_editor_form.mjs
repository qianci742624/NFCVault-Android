/**
 * card_editor_form.mjs — Unified Card Builder Hydration & Edit Submit Payload Resolver.
 * Unidirectional DAG Level 2 (keeps card_editor_controller.mjs lean < 850 lines).
 */
import { bridge } from "./nfc.mjs";
import { logError } from "./storage.mjs";
import { resolveCardUrl } from "./lab.mjs";
import {
  isValidAndroidPackage,
  normalizeBluetoothMac,
} from "./app_state.mjs";

export function snapshotActiveSceneSignature(kind, el, getProToolsCtrl) {
  if (kind === "app-launch") {
    return JSON.stringify([el("tpl-app-uri")?.value || "", el("tpl-app-pkg")?.value || ""]);
  }
  if (kind === "move-car") {
    return JSON.stringify([
      getProToolsCtrl()?.getMoveMode?.() || "tel",
      el("tpl-move-phone")?.value || "",
      el("tpl-move-body")?.value || "",
    ]);
  }
  if (kind === "auto-task") {
    return JSON.stringify(getProToolsCtrl()?.getAutoSteps?.() || []);
  }
  const data = getProToolsCtrl()?.captureSceneDataForKey?.(kind);
  return data ? JSON.stringify(data) : "";
}

export function hydrateUnifiedBuilderForCard({
  targetKind,
  card,
  model,
  el,
  getReadCtrl,
  getLabCtrl,
  getProToolsCtrl,
}) {
  const initial = {
    wifi: null,
    payload: "",
    aar: "",
    bt: null,
    vcard: null,
    sceneSig: "",
  };

  if (targetKind === "__multi__" || targetKind === "__raw__") {
    getReadCtrl()?.clearBuilderKindSelection?.();
    const specialSlot = el("edit-special-slot");
    if (targetKind === "__multi__") {
      const multiEl = el("edit-group-multi");
      const cnt = Array.isArray(card.multiRecords) ? card.multiRecords.length : 0;
      if (el("edit-multi-summary")) {
        el("edit-multi-summary").textContent = `${cnt > 0 ? `包含 ${cnt} 条记录` : "复合记录"}${card.aarPkg ? ` · AAR:${card.aarPkg}` : ""}${card.summary ? ` — ${card.summary}` : ""}`;
      }
      if (multiEl && specialSlot) {
        multiEl.hidden = false;
        specialSlot.append(multiEl);
      }
    } else {
      const rawEl = el("edit-group-raw");
      if (el("edit-raw-summary")) {
        el("edit-raw-summary").textContent = card.summary || "已保存的原始 NDEF 字节数据";
      }
      if (rawEl && specialSlot) {
        rawEl.hidden = false;
        specialSlot.append(rawEl);
      }
    }
    return initial;
  }

  if (targetKind === "url") {
    initial.payload = model.url || "";
    initial.aar = model.aarPkg || "";
    if (el("input-url")) el("input-url").value = initial.payload;
    if (el("edit-aar")) el("edit-aar").value = initial.aar;
  } else if (targetKind === "music-tpl") {
    initial.payload = model.url || "";
    initial.aar = model.aarPkg || "";
    if (el("lab-tpl-url")) el("lab-tpl-url").value = initial.payload;
    if (el("edit-aar")) el("edit-aar").value = initial.aar;
    getLabCtrl()?.updateMusicPreview?.();
  } else if (targetKind === "text") {
    const val = (card.payloadText && card.payloadText !== card.uid)
      ? card.payloadText
      : ((card.summary && card.summary !== card.uid) ? card.summary : "");
    initial.payload = val;
    if (el("input-text")) el("input-text").value = val;
  } else if (targetKind === "wifi") {
    const initialSsid = card.payloadText || (card.summary || "").replace(/^Wi-Fi\s*·\s*/, "");
    let initialPass = card.wifiPass || "";
    if (!initialPass && card.ndefBase64) {
      try { initialPass = bridge?.extractWifiPass?.(card.ndefBase64) || ""; } catch (err) { logError("app", err); }
    }
    initial.wifi = { ssid: initialSsid, pass: initialPass };
    if (el("input-ssid")) el("input-ssid").value = initialSsid;
    if (el("input-pass")) el("input-pass").value = initialPass;
  } else if (targetKind === "bt-oob") {
    initial.bt = { mac: model.btMac || "", name: model.btName || "" };
    getProToolsCtrl()?.hydrateSceneForCard?.("bt-oob", card, model);
  } else if (targetKind === "vcard") {
    initial.vcard = {
      name: model.vcName || "",
      phone: model.vcPhone || "",
      email: model.vcEmail || "",
      url: model.vcUrl || "",
    };
    if (el("rc-vc-name")) el("rc-vc-name").value = initial.vcard.name;
    if (el("rc-vc-phone")) el("rc-vc-phone").value = initial.vcard.phone;
    if (el("rc-vc-email")) el("rc-vc-email").value = initial.vcard.email;
    if (el("rc-vc-url")) el("rc-vc-url").value = initial.vcard.url;
  } else if (targetKind !== "uid") {
    initial.aar = model.aarPkg || "";
    if (el("edit-aar")) el("edit-aar").value = initial.aar;
    getProToolsCtrl()?.hydrateSceneForCard?.(targetKind, card, model);
    initial.sceneSig = snapshotActiveSceneSignature(targetKind, el, getProToolsCtrl);
  }
  getReadCtrl()?.setKind?.(targetKind, { keepExpandedPreview: true, silentEditNotify: true });
  return initial;
}

export function resolveEditedCardSubmission({
  card,
  inputName,
  uid,
  editActiveKind,
  editInitialKind,
  editInitialName,
  initial,
  el,
  setEditStatus,
  getLabCtrl,
  getProToolsCtrl,
}) {
  let finalName = inputName || card.name || "NFC 卡片";
  let newKind = card.kind;
  let newSceneKind = card.sceneKind || "";
  let newSceneData = card.sceneData ?? null;
  let newNdef = card.ndefBase64 || "";
  let newSummary = card.summary || "";
  let newPayload = card.payloadText || "";
  let newWifiPass = card.wifiPass || "";
  let newAarPkg = card.aarPkg || "";
  let newBtMac = card.btMac || "";
  let newBtName = card.btName || "";
  let newVc = { name: card.vcName || "", phone: card.vcPhone || "", email: card.vcEmail || "", url: card.vcUrl || "" };
  let newMultiRecords = card.multiRecords;
  let newAutoSteps = card.autoSteps;
  let pendingMusicCandidateId = "";
  const kindChanged = editActiveKind !== editInitialKind;

  if (editActiveKind === "__multi__" || editActiveKind === "__raw__") {
    // Unchanged multi-record or opaque raw NDEF card: preserve exact bytes & metadata
  } else if (editActiveKind === "url") {
    const rawUrl = (el("input-url")?.value || "").trim();
    const parsedUrl = (!kindChanged && rawUrl === initial.payload) ? initial.payload : resolveCardUrl(rawUrl);
    const aar = (el("edit-aar")?.value || "").trim();
    if (!parsedUrl && !aar) { setEditStatus("请至少填写链接或 Android 应用包名 AAR", true); return null; }
    if (aar && !isValidAndroidPackage(aar)) { setEditStatus("应用包名格式有误（如 com.tencent.mm）", true); return null; }
    const changed = kindChanged || parsedUrl !== initial.payload || aar !== initial.aar || !newNdef;
    if (changed) {
      const encoded = aar
        ? (bridge?.encodeMultiNdef?.(JSON.stringify(parsedUrl ? [{ type: "url", value1: parsedUrl }] : []), aar) || "")
        : (bridge?.encodeNdef?.("url", parsedUrl, "") || "");
      if (!encoded) { setEditStatus("NDEF 重新编码失败，请检查链接或包名", true); return null; }
      newNdef = encoded;
      newMultiRecords = null;
      newAutoSteps = undefined;
    }
    newKind = "url";
    newSceneKind = "url";
    newSceneData = null;
    newAarPkg = aar;
    newPayload = parsedUrl;
    newSummary = parsedUrl ? (aar ? `${parsedUrl} · AAR:${aar}` : parsedUrl) : `启动应用 · ${aar}`;
  } else if (editActiveKind === "music-tpl") {
    const rawMusic = (el("lab-tpl-url")?.value || "").trim();
    const aar = (el("edit-aar")?.value || "").trim();
    if (aar && !isValidAndroidPackage(aar)) { setEditStatus("应用包名格式有误（如 com.tencent.mm）", true); return null; }
    const onlyAarChanged = !kindChanged && rawMusic === initial.payload && aar !== initial.aar;
    const musicUnchanged = !kindChanged && rawMusic === initial.payload && aar === initial.aar && Boolean(newNdef);
    if (onlyAarChanged) {
      const encoded = aar
        ? (bridge?.encodeMultiNdef?.(JSON.stringify(rawMusic ? [{ type: "url", value1: rawMusic }] : []), aar) || "")
        : (bridge?.encodeNdef?.("url", rawMusic, "") || "");
      if (!encoded) { setEditStatus("NDEF 重新编码失败，请检查包名", true); return null; }
      newNdef = encoded;
      newAarPkg = aar;
      newSummary = rawMusic ? (aar ? `${rawMusic} · AAR:${aar}` : rawMusic) : `启动应用 · ${aar}`;
    } else if (!musicUnchanged) {
      const built = getLabCtrl()?.buildMusicCard?.(inputName, {
        explicitName: inputName,
        initialEditName: editInitialName,
        replaceTitleWhenUnchanged: true,
        replaceExistingCover: true,
      });
      if (!built) return null;
      finalName = built.name || finalName;
      newKind = built.kind;
      newSceneKind = "music-tpl";
      newSceneData = null;
      newNdef = built.ndefBase64;
      newPayload = built.payloadText;
      newAarPkg = built.aarPkg || "";
      newSummary = built.summary;
      newMultiRecords = null;
      newAutoSteps = undefined;
      pendingMusicCandidateId = built.id;
    }
  } else if (editActiveKind === "text") {
    const input = el("input-text")?.value ?? "";
    const text = (!kindChanged && input === initial.payload.replace(/\r\n?/g, "\n")) ? initial.payload : input;
    if (!text.trim()) { setEditStatus("文本不能为空", true); return null; }
    if (kindChanged || text !== initial.payload || !newNdef) {
      const encoded = bridge?.encodeNdef?.("text", text, "") || "";
      if (!encoded) { setEditStatus("文本 NDEF 编码失败，请检查输入内容", true); return null; }
      newNdef = encoded;
      newMultiRecords = null;
      newAutoSteps = undefined;
    }
    newKind = "text";
    newSceneKind = "text";
    newSceneData = null;
    newAarPkg = "";
    newSummary = text;
    newPayload = text;
  } else if (editActiveKind === "wifi") {
    const ssid = el("input-ssid")?.value ?? "";
    const pass = el("input-pass")?.value ?? "";
    if (!ssid.trim()) { setEditStatus("Wi-Fi 名称不能为空", true); return null; }
    const unchanged = !kindChanged && initial.wifi && ssid === initial.wifi.ssid && pass === initial.wifi.pass;
    if (!unchanged || !newNdef) {
      const encoded = bridge?.encodeNdef?.("wifi", ssid, pass) || "";
      if (!encoded) { setEditStatus("Wi-Fi NDEF 编码失败，请检查名称与密码", true); return null; }
      newNdef = encoded;
      newMultiRecords = null;
      newAutoSteps = undefined;
    }
    newKind = "wifi";
    newSceneKind = "wifi";
    newSceneData = null;
    newAarPkg = "";
    newSummary = `Wi-Fi · ${ssid}`;
    newPayload = ssid;
    newWifiPass = pass;
  } else if (editActiveKind === "bt-oob") {
    const macRaw = (el("tpl-bt-mac")?.value || "").trim();
    const cleanMac = normalizeBluetoothMac(macRaw);
    const formattedMac = cleanMac.length === 12 ? cleanMac.replace(/(..)(?=.)/g, "$1:") : "";
    const devName = (el("tpl-bt-devname")?.value || "").trim();
    const unchanged = !kindChanged && initial.bt && formattedMac === initial.bt.mac && devName === initial.bt.name;
    if (!unchanged || !newNdef) {
      const built = getProToolsCtrl()?.buildInlineSceneCard?.("bt-oob", finalName);
      if (!built) return null;
      newKind = "bluetooth";
      newSceneKind = "bt-oob";
      newSceneData = null;
      newNdef = built.ndefBase64;
      newBtMac = built.btMac;
      newBtName = built.btName;
      newPayload = built.payloadText;
      newSummary = built.summary;
      newAarPkg = "";
      newMultiRecords = null;
      newAutoSteps = undefined;
    }
  } else if (editActiveKind === "vcard") {
    const vcName = (el("rc-vc-name")?.value || "").trim();
    const vcPhone = (el("rc-vc-phone")?.value || "").trim();
    const vcEmail = (el("rc-vc-email")?.value || "").trim();
    const vcUrl = (el("rc-vc-url")?.value || "").trim();
    const unchanged = !kindChanged && initial.vcard &&
      vcName === initial.vcard.name && vcPhone === initial.vcard.phone &&
      vcEmail === initial.vcard.email && vcUrl === initial.vcard.url;
    if (!unchanged || !newNdef) {
      if (!vcName && !vcPhone && !vcEmail && !vcUrl) { setEditStatus("请至少填写一项名片信息", true); return null; }
      const encoded = bridge?.encodeVcard?.(vcName, vcPhone, vcEmail, vcUrl) || "";
      if (!encoded) { setEditStatus("电子名片编码失败", true); return null; }
      newNdef = encoded;
      newKind = "vcard";
      newSceneKind = "vcard";
      newSceneData = null;
      newVc = { name: vcName, phone: vcPhone, email: vcEmail, url: vcUrl };
      newPayload = [vcName, vcPhone, vcEmail, vcUrl].filter(Boolean).join(" / ");
      newSummary = newPayload;
      newAarPkg = "";
      newMultiRecords = null;
      newAutoSteps = undefined;
    }
  } else if (editActiveKind === "uid") {
    if (!uid) { setEditStatus("纯 UID 卡需要保留卡号", true); return null; }
    newKind = "uid";
    newSceneKind = "uid";
    newSceneData = null;
    newNdef = "";
    newAarPkg = "";
    newPayload = "";
    newSummary = `静态卡号 · ${uid}`;
    newMultiRecords = null;
    newAutoSteps = undefined;
  } else {
    const currentSig = snapshotActiveSceneSignature(editActiveKind, el, getProToolsCtrl);
    const sceneUnchanged = !kindChanged && initial.sceneSig && currentSig === initial.sceneSig && Boolean(newNdef);
    if (!sceneUnchanged) {
      const built = getProToolsCtrl()?.buildInlineSceneCard?.(editActiveKind, finalName);
      if (!built) return null;
      newKind = built.kind;
      newSceneKind = editActiveKind;
      newSceneData = built.sceneData ?? null;
      newSummary = built.summary;
      newPayload = built.payloadText;
      newAarPkg = built.aarPkg || "";
      newMultiRecords = built.multiRecords ?? null;
      newAutoSteps = built.autoSteps;
      if (editActiveKind === "auto-task") {
        const existingUri = (card.kind === "auto" && card.payloadText) ? card.payloadText : `nfcvault://auto/${card.id}`;
        newPayload = existingUri;
        if (card.kind === "auto" && card.ndefBase64) {
          newNdef = card.ndefBase64;
        } else {
          const encoded = bridge?.encodeNdef?.("url", existingUri, "") || "";
          if (!encoded) { setEditStatus("组合任务 NDEF 编码失败", true); return null; }
          newNdef = encoded;
        }
      } else {
        newNdef = built.ndefBase64;
      }
    }
  }

  if (editActiveKind !== "uid" && !String(newNdef || "").trim()) {
    setEditStatus("NDEF 编码数据为空，已阻止保存", true);
    return null;
  }

  // Sanitize unrelated sensitive fields when card kind changes so old Wi-Fi pass / vCard / BT MAC never leak
  if (newKind !== "wifi") newWifiPass = "";
  if (newKind !== "bluetooth") {
    newBtMac = "";
    newBtName = "";
  }
  if (newKind !== "vcard") {
    newVc = { name: "", phone: "", email: "", url: "" };
  }

  return {
    finalName,
    newKind,
    newSceneKind,
    newSceneData,
    newNdef,
    newSummary,
    newPayload,
    newWifiPass,
    newAarPkg,
    newBtMac,
    newBtName,
    newVc,
    newMultiRecords,
    newAutoSteps,
    pendingMusicCandidateId,
  };
}
