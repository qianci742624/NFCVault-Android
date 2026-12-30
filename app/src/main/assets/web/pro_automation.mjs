/**
 * pro_automation.mjs — Multi-Record Composite NDEF Builder, UID Auto Rules, Sticker Assets & HCE Sniffer/APDU.
 * Unidirectional DAG Level 2 (extracted from pro_tools.mjs in v3.1.0 build 349).
 */
import { bridge } from "./nfc.mjs";
import { escapeHtml, logError } from "./storage.mjs";
import { normalizeUidInput, parseStrictHexBytes } from "./app_state.mjs";
import { createCompositeEditorController } from "./composite_editor.mjs";
import {
  buildStickerAssetMetaHtml,
  fmtShortTime,
  isUnsafeWebOrActionUrl,
  normalizeUid,
  simpleHash,
} from "./pro_pure.mjs";

const ASSET_TRACK_KEY = "nfcvault-sticker-assets-v1";
const UID_AUTO_KEY = "nfcvault-uid-automation-v1";

export function createProAutomationController(ctx) {
  const {
    el,
    showToast,
    getCards,
    syncSticker,
    triggerCardLocalById,
    setStatus,
    armProTool,
    loadJson,
    saveJson,
  } = ctx;

  const {
    renderMultiRecords,
    openMultiEditorForCard,
    resetMultiEditorState,
    clearMultiEditorInputs,
  } = createCompositeEditorController(ctx);

  let apduLogs = [];
  let customApduRules = [];
  let customHceAids = [];
  let stickerAssets = loadJson(ASSET_TRACK_KEY, {});
  let uidAutoRules = loadJson(UID_AUTO_KEY, []);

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
      info.innerHTML = `<strong>${escapeHtml(rule.label || rule.uid)}</strong><span class="micro-note">UID ${escapeHtml(rule.uid)} → ${escapeHtml(rule.actionSummary)}</span>`;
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
    const uidRes = normalizeUidInput(el("uid-auto-uid")?.value || "");
    if (!uidRes.ok || !uidRes.uid) {
      setStatus("uid-auto-status", uidRes.ok ? "请输入有效的实体卡 UID（4、7 或 10 字节十六进制）" : uidRes.error, "error");
      return;
    }
    const uid = uidRes.uid;
    const actionType = el("uid-auto-type")?.value || "url";
    const label = (el("uid-auto-label")?.value || "").trim() || `废卡 ${uid.slice(-5)}`;
    let actionValue = "";
    let actionSummary = "";
    if (actionType === "card") {
      const cid = el("uid-auto-card")?.value || "";
      const c = getCards().find((x) => x.id === cid);
      if (!c) { setStatus("uid-auto-status", "请先选择要触发的卡包卡片", "error"); return; }
      actionValue = cid;
      actionSummary = `本机触发「${c.name}」`;
    } else if (actionType === "url") {
      actionValue = (el("uid-auto-value")?.value || "").trim();
      if (!actionValue) { setStatus("uid-auto-status", "请填写要打开的链接或深链", "error"); return; }
      if (isUnsafeWebOrActionUrl(actionValue)) {
        setStatus("uid-auto-status", "链接协议不在安全允许范围内", "error");
        return;
      }
      actionSummary = `打开链接 ${actionValue.slice(0, 28)}`;
    } else {
      actionValue = (el("uid-auto-value")?.value || "").trim();
      if (!actionValue) { setStatus("uid-auto-status", "请填写要自动复制的文本", "error"); return; }
      actionSummary = `复制文本「${actionValue.slice(0, 18)}」`;
    }
    const existingIdx = uidAutoRules.findIndex((r) => r.uid === uid);
    const entry = { uid, label, actionType, actionValue, actionSummary };
    if (existingIdx >= 0) uidAutoRules[existingIdx] = entry;
    else uidAutoRules.unshift(entry);
    saveJson(UID_AUTO_KEY, uidAutoRules);
    renderUidAutoRules();
    setStatus("uid-auto-status", `已绑定 UID ${uid}`, "ok");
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
    if (rule.actionType === "card") {
      triggerCardLocalById?.(rule.actionValue);
      setStatus("uid-auto-status", `已触发「${rule.label}」→ ${rule.actionSummary}`, "ok");
    } else if (rule.actionType === "url") {
      let ok = false;
      let errMsg = "";
      try {
        const raw = bridge?.triggerLocalCard?.("", "url", rule.actionValue, "", uid);
        const parsed = raw ? JSON.parse(raw) : null;
        ok = Boolean(parsed?.ok);
        errMsg = parsed?.message || "";
      } catch (err) {
        logError("pro.uidAutoTrigger", err);
      }
      if (ok) {
        setStatus("uid-auto-status", `已触发「${rule.label}」→ ${rule.actionSummary}`, "ok");
      } else {
        setStatus("uid-auto-status", errMsg || `触发「${rule.label}」失败，请检查链接协议或目标应用`, "error");
      }
    } else if (rule.actionType === "copy") {
      bridge?.copyText?.(rule.actionValue);
      setStatus("uid-auto-status", `已触发「${rule.label}」→ 已复制文本`, "ok");
      showToast(`已复制：${rule.actionValue.slice(0, 24)}`, false);
    }
  }

  function persistAssets() {
    saveJson(ASSET_TRACK_KEY, stickerAssets);
    renderStickerAssets();
  }

  // Only accepted sessions reach here. A temporary write changes the tag,
  // not its association. Keep the last card write time for that association.
  function recordStickerOutcome(res, operation, bytes = "", card = null) {
    const uid = normalizeUid(res?.uid);
    if (!uid || res.aborted || res.written === false) return;
    const rec = stickerAssets[uid];
    if (res.written && (!res.ok || res.verified === false)) {
      if (!rec || rec.needsCheck) return;
      rec.needsCheck = true;
    } else if (!res.ok) {
      return;
    } else if (card?.id && bytes && (operation === "batch" || operation === "write")) {
      stickerAssets[uid] = {
        tagUid: uid, cardId: card.id, cardName: card.name || "NFC 贴纸",
        ndefHash: simpleHash(bytes), writtenAt: Date.now(),
      };
    } else {
      if (!rec) return;
      const empty = operation === "wipe" || operation === "format";
      if (!empty && !bytes) return;
      rec.ndefHash = empty ? "" : simpleHash(bytes);
      delete rec.needsCheck;
    }
    persistAssets();
  }

  function lookupStickerAsset(tagUid, liveInfo = null) {
    const uid = normalizeUid(tagUid);
    if (!uid) return null;
    const rec = stickerAssets[uid];
    if (!rec) return null;
    const card = getCards().find((c) => c.id === rec.cardId) || null;
    const cardHash = card?.ndefBase64 ? simpleHash(card.ndefBase64) : "";
    let syncReason = "history_only";
    if (liveInfo) {
      const status = liveInfo.ndefReadStatus;
      const empty = status === "empty_ndef";
      const hasBytes = liveInfo.hasNdef && liveInfo.ndefBase64;
      if (status === "read_error" || (!empty && !hasBytes)) {
        syncReason = "read_error";
      } else {
        const observed = empty ? "" : simpleHash(liveInfo.ndefBase64);
        if (rec.needsCheck || observed !== rec.ndefHash) {
          rec.ndefHash = observed;
          delete rec.needsCheck;
          persistAssets();
        }
        syncReason = empty ? "tag_empty" : observed === cardHash ? "verified_match" : "tag_modified";
      }
    } else if (rec.needsCheck) {
      syncReason = "read_error";
    } else if (cardHash !== rec.ndefHash) {
      syncReason = "card_updated";
    }
    if (!cardHash) syncReason = "no_payload";
    const outOfSync = Boolean(cardHash && cardHash !== rec.ndefHash && syncReason !== "read_error");
    return { ...rec, card, outOfSync, syncReason };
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
      const outOfSync = Boolean(!rec.needsCheck && card?.ndefBase64 && simpleHash(card.ndefBase64) !== rec.ndefHash);
      const row = document.createElement("div");
      row.className = "asset-row";

      const meta = document.createElement("div");
      meta.className = "asset-meta";
      meta.innerHTML = buildStickerAssetMetaHtml({
        cardName: card?.name || rec.cardName,
        tagUid: rec.tagUid,
        timeText: fmtShortTime(rec.writtenAt),
        outOfSync,
        cardMissing: !card,
        noPayload: !card?.ndefBase64,
        needsCheck: rec.needsCheck,
      });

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
        persistAssets();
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
        `<strong>${escapeHtml(rule.label || "自定义规则")}</strong>` +
        `<span class="micro-note">RX ${escapeHtml(rule.matchPrefix)}* → TX ${escapeHtml(rule.responseHex)}</span>`;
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
    const matchPrefix = parseStrictHexBytes(el("hce-rule-match")?.value || "");
    const responseHex = parseStrictHexBytes(el("hce-rule-resp")?.value || "");
    if (!matchPrefix || matchPrefix.length < 4 || matchPrefix.length % 2 !== 0) {
      setStatus("hce-rule-status", "匹配前缀须为偶数位十六进制（如 00A40400）", "error");
      return;
    }
    if (!responseHex || responseHex.length < 4 || responseHex.length % 2 !== 0) {
      setStatus("hce-rule-status", "应答报文须为偶数位十六进制且包含状态字 SW（如 9000）", "error");
      return;
    }
    if (customApduRules.length >= 64) {
      setStatus("hce-rule-status", "自定义 APDU 应答规则已达 64 条上限，请先删除旧规则", "error");
      return;
    }
    setStatus("hce-rule-status", "已添加自定义 APDU 应答规则", "ok");
    customApduRules.unshift({ label, matchPrefix, responseHex, enabled: true });
    bridge?.saveCustomApduRules?.(JSON.stringify(customApduRules));
    if (el("hce-rule-match")) el("hce-rule-match").value = "";
    if (el("hce-rule-resp")) el("hce-rule-resp").value = "";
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

  function clearAutomationInputs(toolKey) {
    if (toolKey === "multi-ndef") {
      clearMultiEditorInputs();
      return true;
    }
    if (toolKey === "uid-auto") {
      if (el("uid-auto-uid")) el("uid-auto-uid").value = "";
      if (el("uid-auto-label")) el("uid-auto-label").value = "";
      if (el("uid-auto-value")) el("uid-auto-value").value = "";
      setStatus("uid-auto-status", "");
      return true;
    }
    return false;
  }

  function handleApduPacket(pkt) {
    if (!pkt) return;
    apduLogs.push(pkt);
    if (apduLogs.length > 120) apduLogs.shift();
    renderApduLogs();
  }

  renderStickerAssets();
  renderUidAutoRules();

  return {
    renderMultiRecords,
    openMultiEditorForCard,
    resetMultiEditorState,
    renderUidAutoRules,
    handleUidAutoTag,
    recordStickerOutcome,
    lookupStickerAsset,
    renderStickerAssets,
    refreshHceDebugUi,
    clearAutomationInputs,
    handleApduPacket,
  };
}
