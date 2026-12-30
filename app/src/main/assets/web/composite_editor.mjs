/**
 * composite_editor.mjs — Multi-Record Composite NDEF Card Editor.
 * Unidirectional DAG Level 2 (extracted from pro_automation.mjs for maintainability).
 */
import { bridge, hwState } from "./nfc.mjs";
import {
  hasOnlyApplicationRecord,
  isValidAndroidPackage,
  validateBluetoothDeviceName,
} from "./app_state.mjs";

export const MULTI_TYPES = [
  ["url", "网址 URI"],
  ["text", "纯文本"],
  ["wifi", "Wi-Fi 配网"],
  ["bluetooth", "蓝牙 OOB 一碰配对"],
  ["tel", "一键拨号"],
  ["sms", "发送短信"],
  ["mailto", "发送邮件"],
  ["geo", "地理坐标"],
  ["mime", "自定义 MIME 数据"],
];

const PRIMARY_PLACEHOLDERS = {
  url: "https:// 或深链（如 alipays://）",
  text: "输入纯文本内容",
  wifi: "Wi-Fi 名称 (SSID)",
  bluetooth: "蓝牙 MAC 地址（如 AA:BB:CC:DD:EE:FF）",
  tel: "电话号码（如 13800138000）",
  sms: "收件人号码",
  mailto: "收件人邮箱",
  geo: "纬度,经度（如 39.9042,116.4074）",
  mime: "MIME 类型（如 text/plain 或 application/json）",
};

const SECONDARY_PLACEHOLDERS = {
  wifi: "Wi-Fi 密码（开放网络留空）",
  bluetooth: "蓝牙设备名称（如 Marshall）",
  sms: "短信正文",
  mime: "数据负载（纯文本或 JSON）",
  mailto: "邮件主题",
};

const MIME_TYPE_RE = /^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/i;
const PRESERVE_WHITESPACE_TYPES = new Set(["text", "wifi"]);
const MULTILINE_SECONDARY_TYPES = new Set(["sms", "mime"]);
const MAX_MULTI_RECORDS = 6;

export function createCompositeEditorController(ctx) {
  const {
    el,
    showToast,
    getCards,
    commitCards,
    renderWallet,
    renderWriteSources,
    openDetail,
    selectWriteWithCard,
    setStatus,
    makeCardShell,
    saveGeneratedCard,
    openToolSheet,
    closeToolSheet,
  } = ctx;

  let editingMultiCardId = "";
  let initialComposite = null;
  let multiRecords = [
    { type: "url", value1: "", value2: "", value3: "", value4: "" },
  ];
  const contentKey = (aar) => JSON.stringify([multiRecords, aar]);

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
      sel.innerHTML = MULTI_TYPES.map(([v, l]) => `<option value="${v}"${rec.type === v ? " selected" : ""}>${l}</option>`).join("");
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

      const i1 = document.createElement(rec.type === "text" ? "textarea" : "input");
      i1.placeholder = PRIMARY_PLACEHOLDERS[rec.type] || "内容";
      i1.value = rec.value1 || "";
      i1.addEventListener("input", () => { multiRecords[idx].value1 = i1.value; });
      card.append(i1);

      if (Object.prototype.hasOwnProperty.call(SECONDARY_PLACEHOLDERS, rec.type)) {
        const i2 = document.createElement(MULTILINE_SECONDARY_TYPES.has(rec.type) ? "textarea" : "input");
        i2.placeholder = SECONDARY_PLACEHOLDERS[rec.type];
        i2.value = rec.value2 || "";
        i2.addEventListener("input", () => { multiRecords[idx].value2 = i2.value; });
        card.append(i2);
      }
      box.append(card);
    });
  }

  el("multi-rec-add")?.addEventListener("click", () => {
    if (multiRecords.length >= MAX_MULTI_RECORDS) {
      setStatus("multi-status", `最多组合 ${MAX_MULTI_RECORDS} 条 NDEF 记录`, "error");
      return;
    }
    multiRecords.push({ type: "text", value1: "", value2: "", value3: "", value4: "" });
    renderMultiRecords();
  });

  function buildCompositeCardObject() {
    const aar = (el("multi-aar-pkg")?.value || "").trim();
    const fail = (message) => {
      setStatus("multi-status", message, "error");
      return null;
    };
    if (aar && !isValidAndroidPackage(aar)) {
      return fail("应用包名格式有误，请检查 AAR");
    }
    const valid = [];
    for (const [i, row] of multiRecords.entries()) {
      if (!row.value1.trim()) {
        // The initial blank URL row is the placeholder for a pure AAR card.
        if (aar && multiRecords.length === 1 && row.type === "url" && !row.value1 &&
            (!initialComposite || initialComposite.pureAar)) continue;
        return fail(`第 ${i + 1} 条记录缺少内容，请填写或点击删除`);
      }
      if (row.type === "mime" && (!MIME_TYPE_RE.test(row.value1.trim()) || !row.value2)) {
        return fail(`第 ${i + 1} 条记录需要有效 MIME 类型和正文`);
      }
      valid.push(row);
    }
    if (valid.length === 0 && !aar) {
      return fail("请至少填写一条记录或 AAR 应用包名");
    }
    for (const r of valid) {
      if (r.type === "bluetooth" && r.value2) {
        const btNameCheck = validateBluetoothDeviceName(r.value2);
        if (!btNameCheck.ok) return fail(btNameCheck.error);
      }
    }
    const b64 = bridge?.encodeMultiNdef?.(JSON.stringify(valid), aar) || "";
    if (!b64) {
      return fail("复合 NDEF 编码失败，请检查 MAC/链接格式");
    }
    setStatus("multi-status", "");
    const name = (el("multi-card-name")?.value || "").trim() || `复合卡 (${valid.length}条${aar ? "+AAR" : ""})`;
    const summaryParts = valid.map((r) => {
      const displayVal = PRESERVE_WHITESPACE_TYPES.has(r.type) ? r.value1 : r.value1.trim();
      return `${r.type.toUpperCase()}:${displayVal.slice(0, 24)}`;
    });
    if (aar) summaryParts.push(`AAR:${aar}`);
    const c = makeCardShell({
      name,
      kind: "multi",
      summary: summaryParts.join(" · "),
      payloadText: valid[0] ? (PRESERVE_WHITESPACE_TYPES.has(valid[0].type) ? valid[0].value1 : valid[0].value1.trim()) : aar,
      aarPkg: aar,
      multiRecords: valid.map((r) => ({ type: r.type, value1: r.value1 || "", value2: r.value2 || "", value3: r.value3 || "", value4: r.value4 || "" })),
      ndefBase64: b64,
      theme: "indigo",
    });
    c.wifiPass = valid.find((r) => r.type === "wifi")?.value2 || "";
    return c;
  }

  function saveOrUpdateCompositeCard(goWrite) {
    const current = editingMultiCardId ? getCards().find((c) => c.id === editingMultiCardId) : null;
    if (editingMultiCardId && (!current || current.ndefBase64 !== initialComposite?.bytes)) {
      setStatus("multi-status", "卡片已变化，请重新打开编辑器", "error");
      return;
    }
    const aar = (el("multi-aar-pkg")?.value || "").trim();
    const nameOnly = Boolean(current?.ndefBase64 && contentKey(aar) === initialComposite?.key);
    const built = nameOnly
      ? { ...current, name: (el("multi-card-name")?.value || "").trim() || current.name }
      : buildCompositeCardObject();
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
        t.updatedAt = Date.now();
        if (nameOnly) return draft;
        t.kind = "multi";
        t.summary = built.summary;
        t.payloadText = built.payloadText;
        t.aarPkg = built.aarPkg;
        t.multiRecords = built.multiRecords;
        t.wifiPass = built.wifiPass;
        t.ndefBase64 = built.ndefBase64;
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

  function openMultiEditorForCard(card) {
    if (!card) return false;
    const saved = Array.isArray(card.multiRecords) ? card.multiRecords : [];
    const pureAar = saved.length === 0 && hasOnlyApplicationRecord(card.ndefBase64, card.aarPkg);
    if (card.incompleteMulti || (!saved.length && !pureAar) || saved.length > MAX_MULTI_RECORDS ||
        saved.some((row) => !row || !MULTI_TYPES.some(([type]) => type === row.type))) {
      showToast("无法完整回填记录，可在当前页改名，原内容已保留", true);
      return false;
    }
    editingMultiCardId = card.id;
    multiRecords = (pureAar ? [{ type: "url" }] : saved).map((r) => ({
      type: r.type || "url",
      value1: r.value1 || "",
      value2: r.value2 || "",
      value3: r.value3 || "",
      value4: r.value4 || "",
    }));
    initialComposite = {
      bytes: card.ndefBase64,
      key: contentKey((card.aarPkg || "").trim()),
      pureAar,
    };
    setStatus("multi-status", "");
    if (el("multi-card-name")) el("multi-card-name").value = card.name || "";
    if (el("multi-aar-pkg")) el("multi-aar-pkg").value = card.aarPkg || "";
    renderMultiRecords();
    openToolSheet("multi-ndef");
    if (el("tool-sheet-title")) el("tool-sheet-title").textContent = "编辑多记录复合卡";
    if (el("multi-save-btn")) el("multi-save-btn").textContent = "保存修改";
    if (el("multi-write-btn")) el("multi-write-btn").textContent = "保存并写入贴纸";
    return true;
  }

  function clearMultiEditorInputs() {
    if (el("multi-card-name")) el("multi-card-name").value = "";
    if (el("multi-aar-pkg")) el("multi-aar-pkg").value = "";
    multiRecords = [{ type: "url", value1: "", value2: "", value3: "", value4: "" }];
    renderMultiRecords();
  }

  function resetMultiEditorState() {
    const wasEditing = Boolean(editingMultiCardId);
    editingMultiCardId = "";
    initialComposite = null;
    if (el("multi-save-btn")) el("multi-save-btn").textContent = "存入卡包";
    if (el("multi-write-btn")) el("multi-write-btn").textContent = "创建并写入贴纸";
    if (wasEditing) {
      clearMultiEditorInputs();
    }
  }

  renderMultiRecords();

  return {
    renderMultiRecords,
    openMultiEditorForCard,
    resetMultiEditorState,
    clearMultiEditorInputs,
  };
}
