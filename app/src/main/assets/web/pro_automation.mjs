/**
 * pro_automation.mjs — Multi-Record Composite NDEF Builder, UID Auto Rules, Sticker Assets & HCE Sniffer/APDU.
 * Unidirectional DAG Level 2 (extracted from pro_tools.mjs in v3.1.0 build 349).
 */
import { bridge, hwState } from "./nfc.mjs";
import { escapeHtml, logError } from "./storage.mjs";
import {
  buildStickerAssetMetaHtml,
  fmtShortTime,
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
    commitCards,
    renderWallet,
    renderWriteSources,
    openDetail,
    selectWriteWithCard,
    syncSticker,
    triggerCardLocalById,
    setStatus,
    armProTool,
    makeCardShell,
    saveGeneratedCard,
    openToolSheet,
    closeToolSheet,
    loadJson,
    saveJson,
  } = ctx;

  let editingMultiCardId = "";
  let multiRecords = [
    { type: "url", value1: "", value2: "", value3: "", value4: "" },
  ];
  let apduLogs = [];
  let customApduRules = [];
  let customHceAids = [];
  let stickerAssets = loadJson(ASSET_TRACK_KEY, {});
  let uidAutoRules = loadJson(UID_AUTO_KEY, []);

  function renderMultiRecords() {
    const box = el("multi-rec-list");
    if (!box) return;
    box.replaceChildren();
    multiRecords.forEach((rec, idx) => {
      const card = document.createElement("div");
      card.className = "multi-rec-item";

      const head = document.createElement("div");
      head.className = "multi-rec-head";
      const sel = document.createElement("select");
      sel.innerHTML = [
        ["url", "网址 URI"],
        ["text", "纯文本"],
        ["wifi", "Wi-Fi 配网"],
        ["bluetooth", "蓝牙 OOB 一碰配对"],
        ["tel", "一键拨号"],
        ["sms", "发送短信"],
        ["mailto", "发送邮件"],
        ["geo", "地理坐标"],
        ["mime", "自定义 MIME 数据"],
      ].map(([v, l]) => `<option value="${v}"${rec.type === v ? " selected" : ""}>${l}</option>`).join("");
      sel.addEventListener("change", () => {
        multiRecords[idx] = { type: sel.value, value1: "", value2: "", value3: "", value4: "" };
        renderMultiRecords();
      });

      const del = document.createElement("button");
      del.type = "button";
      del.className = "mini-action danger-mini";
      del.textContent = "删除";
      del.disabled = multiRecords.length <= 1;
      del.addEventListener("click", () => {
        multiRecords.splice(idx, 1);
        renderMultiRecords();
      });
      head.append(sel, del);
      card.append(head);

      const p1 = {
        url: "https:// 或深链（如 alipays://）",
        text: "输入纯文本内容",
        wifi: "Wi-Fi 名称 (SSID)",
        bluetooth: "蓝牙 MAC 地址（如 AA:BB:CC:DD:EE:FF）",
        tel: "电话号码（如 13800138000）",
        sms: "收件人号码",
        mailto: "收件人邮箱",
        geo: "纬度,经度（如 39.9042,116.4074）",
        mime: "MIME 类型（如 text/plain 或 application/json）",
      }[rec.type] || "内容";

      const i1 = document.createElement("input");
      i1.type = "text";
      i1.placeholder = p1;
      i1.value = rec.value1 || "";
      i1.addEventListener("input", () => { multiRecords[idx].value1 = i1.value; });
      card.append(i1);

      if (["wifi", "bluetooth", "sms", "mailto", "mime"].includes(rec.type)) {
        const i2 = document.createElement("input");
        i2.type = "text";
        i2.placeholder = rec.type === "wifi"
          ? "Wi-Fi 密码（开放网络留空）"
          : rec.type === "bluetooth"
            ? "蓝牙设备名称（如 Marshall）"
            : rec.type === "sms"
              ? "短信正文"
              : rec.type === "mime"
                ? "数据负载（纯文本或 JSON）"
                : "邮件主题";
        i2.value = rec.value2 || "";
        i2.addEventListener("input", () => { multiRecords[idx].value2 = i2.value; });
        card.append(i2);
      }
      box.append(card);
    });
  }

  el("multi-rec-add")?.addEventListener("click", () => {
    if (multiRecords.length >= 6) { setStatus("multi-status", "最多组合 6 条 NDEF 记录", "error"); return; }
    multiRecords.push({ type: "text", value1: "", value2: "", value3: "", value4: "" });
    renderMultiRecords();
  });

  function buildCompositeCardObject() {
    const valid = multiRecords.filter((r) => (r.value1 || "").trim().length > 0);
    const aar = (el("multi-aar-pkg")?.value || "").trim();
    if (valid.length === 0 && !aar) {
      setStatus("multi-status", "请至少填写一条记录或 AAR 应用包名", "error");
      return null;
    }
    for (const r of valid) {
      if (r.type === "bluetooth" && r.value2) {
        const btNameBytes = new TextEncoder().encode(r.value2.trim()).length;
        if (btNameBytes > 60) {
          setStatus("multi-status", `蓝牙设备名称过长（${btNameBytes}/60 字节），请缩短后再保存`, "error");
          return null;
        }
      }
    }
    const b64 = bridge?.encodeMultiNdef?.(JSON.stringify(valid), aar) || "";
    if (!b64) {
      setStatus("multi-status", "复合 NDEF 编码失败，请检查 MAC/链接格式", "error");
      return null;
    }
    setStatus("multi-status", "");
    const name = (el("multi-card-name")?.value || "").trim() || `复合卡 (${valid.length}条${aar ? "+AAR" : ""})`;
    const summaryParts = valid.map((r) => `${r.type.toUpperCase()}:${r.value1.trim().slice(0, 24)}`);
    if (aar) summaryParts.push(`AAR:${aar}`);
    const c = makeCardShell({
      name,
      kind: "multi",
      summary: summaryParts.join(" · "),
      payloadText: valid[0]?.value1?.trim() || aar,
      aarPkg: aar,
      multiRecords: valid.map((r) => ({ type: r.type, value1: r.value1 || "", value2: r.value2 || "", value3: r.value3 || "", value4: r.value4 || "" })),
      ndefBase64: b64,
      theme: "indigo",
    });
    c.wifiPass = valid.find((r) => r.type === "wifi")?.value2 || "";
    return c;
  }

  function saveOrUpdateCompositeCard(goWrite) {
    const built = buildCompositeCardObject();
    if (!built || !String(built.ndefBase64 || "").trim()) {
      if (built) showToast("复合 NDEF 编码失败，已阻止保存", true);
      return;
    }
    if (editingMultiCardId) {
      const targetId = editingMultiCardId;
      const ok = commitCards((draft) => {
        const t = draft.find((x) => x.id === targetId);
        if (!t) return draft;
        t.name = built.name;
        t.kind = "multi";
        t.summary = built.summary;
        t.payloadText = built.payloadText;
        t.aarPkg = built.aarPkg;
        t.multiRecords = built.multiRecords;
        t.wifiPass = built.wifiPass;
        t.ndefBase64 = built.ndefBase64;
        t.updatedAt = Date.now();
        return draft;
      });
      if (!ok) return;
      if (targetId === hwState.activeHceId && built.ndefBase64) {
        bridge?.activateHceCard?.(targetId, built.name || "NFC 贴纸", built.ndefBase64);
      }
      renderWallet();
      renderWriteSources();
      closeToolSheet();
      if (goWrite) {
        openDetail?.(null);
        selectWriteWithCard(targetId);
        showToast(`已更新「${built.name}」，贴近贴纸即可覆写`, false);
      } else {
        showToast(`已更新复合卡「${built.name}」`, false);
      }
      return;
    }
    saveGeneratedCard(built, goWrite, "multi-ndef");
  }

  el("multi-save-btn")?.addEventListener("click", () => saveOrUpdateCompositeCard(false));
  el("multi-write-btn")?.addEventListener("click", () => saveOrUpdateCompositeCard(true));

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
    const uid = normalizeUid(el("uid-auto-uid")?.value || "");
    if (uid.replace(/:/g, "").length < 8) { setStatus("uid-auto-status", "请输入有效的实体卡 UID（至少 8 位十六进制）", "error"); return; }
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

  function recordStickerWrite(tagUid, card) {
    const uid = normalizeUid(tagUid);
    if (!uid || !card || !card.id || !card.ndefBase64) return;
    stickerAssets[uid] = {
      tagUid: uid,
      cardId: card.id,
      cardName: card.name || "NFC 贴纸",
      ndefHash: simpleHash(card.ndefBase64),
      writtenAt: Date.now(),
    };
    saveJson(ASSET_TRACK_KEY, stickerAssets);
    renderStickerAssets();
  }

  function lookupStickerAsset(tagUid, liveInfo = null) {
    const uid = normalizeUid(tagUid);
    if (!uid) return null;
    const rec = stickerAssets[uid];
    if (!rec) return null;
    const card = getCards().find((c) => c.id === rec.cardId) || null;
    const cardHash = card?.ndefBase64 ? simpleHash(card.ndefBase64) : "";
    let outOfSync = Boolean(cardHash && cardHash !== rec.ndefHash);
    let syncReason = outOfSync ? "card_updated" : "history_only";
    if (liveInfo && cardHash) {
      if (liveInfo.ndefReadStatus === "read_error") {
        outOfSync = false;
        syncReason = "read_error";
      } else if (!liveInfo.hasNdef || !liveInfo.ndefBase64) {
        outOfSync = true;
        syncReason = "tag_empty";
      } else if (simpleHash(liveInfo.ndefBase64) !== cardHash) {
        outOfSync = true;
        syncReason = "tag_modified";
      } else {
        outOfSync = false;
        syncReason = "verified_match";
      }
    }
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
      const outOfSync = Boolean(card && card.ndefBase64 && simpleHash(card.ndefBase64) !== rec.ndefHash);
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
        saveJson(ASSET_TRACK_KEY, stickerAssets);
        renderStickerAssets();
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
    const matchPrefix = (el("hce-rule-match")?.value || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase();
    const responseHex = (el("hce-rule-resp")?.value || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase();
    if (matchPrefix.length < 4 || matchPrefix.length % 2 !== 0) {
      setStatus("hce-rule-status", "匹配前缀须为偶数位十六进制（如 00A40400）", "error");
      return;
    }
    if (responseHex.length < 4 || responseHex.length % 2 !== 0) {
      setStatus("hce-rule-status", "应答报文须包含状态字 SW（如 9000）", "error");
      return;
    }
    if (customApduRules.length >= 64) {
      setStatus("hce-rule-status", "自定义 APDU 应答规则已达 64 条上限，请先删除旧规则", "error");
      return;
    }
    setStatus("hce-rule-status", "已添加自定义 APDU 应答规则", "ok");
    customApduRules.unshift({ label, matchPrefix, responseHex, enabled: true });
    bridge?.saveCustomApduRules?.(JSON.stringify(customApduRules));
    el("hce-rule-match").value = "";
    el("hce-rule-resp").value = "";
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

  function openMultiEditorForCard(card) {
    if (!card) return;
    editingMultiCardId = card.id;
    const saved = Array.isArray(card.multiRecords) && card.multiRecords.length > 0
      ? card.multiRecords
      : [{ type: "url", value1: card.payloadText || "", value2: card.wifiPass || "", value3: "", value4: "" }];
    multiRecords = saved.slice(0, 6).map((r) => ({
      type: r.type || "url",
      value1: r.value1 || "",
      value2: r.value2 || "",
      value3: r.value3 || "",
      value4: r.value4 || "",
    }));
    if (el("multi-card-name")) el("multi-card-name").value = card.name || "";
    if (el("multi-aar-pkg")) el("multi-aar-pkg").value = card.aarPkg || "";
    renderMultiRecords();
    openToolSheet("multi-ndef");
    if (el("tool-sheet-title")) el("tool-sheet-title").textContent = "编辑多记录复合卡";
    if (el("multi-save-btn")) el("multi-save-btn").textContent = "保存修改";
    if (el("multi-write-btn")) el("multi-write-btn").textContent = "保存并写入贴纸";
  }

  function resetMultiEditorState() {
    const wasEditing = Boolean(editingMultiCardId);
    editingMultiCardId = "";
    if (el("multi-save-btn")) el("multi-save-btn").textContent = "存入卡包";
    if (el("multi-write-btn")) el("multi-write-btn").textContent = "创建并写入贴纸";
    if (wasEditing) {
      if (el("multi-card-name")) el("multi-card-name").value = "";
      if (el("multi-aar-pkg")) el("multi-aar-pkg").value = "";
      multiRecords = [{ type: "url", value1: "", value2: "", value3: "", value4: "" }];
      renderMultiRecords();
    }
  }

  function clearAutomationInputs(toolKey) {
    if (toolKey === "multi-ndef") {
      if (el("multi-card-name")) el("multi-card-name").value = "";
      if (el("multi-aar-pkg")) el("multi-aar-pkg").value = "";
      multiRecords = [{ type: "url", value1: "", value2: "", value3: "", value4: "" }];
      renderMultiRecords();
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

  renderMultiRecords();
  renderStickerAssets();
  renderUidAutoRules();

  return {
    renderMultiRecords,
    openMultiEditorForCard,
    resetMultiEditorState,
    renderUidAutoRules,
    handleUidAutoTag,
    recordStickerWrite,
    lookupStickerAsset,
    renderStickerAssets,
    refreshHceDebugUi,
    clearAutomationInputs,
    handleApduPacket,
  };
}
