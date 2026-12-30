/**
 * pro_transit.mjs — Offline Transit & Bank Card Query UI + Masked Privacy Controls.
 * Unidirectional DAG Level 2 (extracted from pro_tools.mjs in v3.1.0 build 349).
 */
import { bridge } from "./nfc.mjs";
import { escapeHtml } from "./storage.mjs";

export function createProTransitController(ctx) {
  const {
    el,
    showToast,
    emitHaptic,
    onFillTransitToForm,
  } = ctx;

  const transitViews = {
    rt: { data: null, revealed: false },
  };

  function paintTransitView(prefix) {
    const state = transitViews[prefix];
    const res = state?.data;
    if (!res) return;
    const revealed = Boolean(state.revealed);

    const nameEl = el(`${prefix}-name`);
    const noEl = el(`${prefix}-no`);
    const balEl = el(`${prefix}-balance`);
    const noteEl = el(`${prefix}-balance-note`);
    const uidEl = el(`${prefix}-uid`);
    const expEl = el(`${prefix}-exp`);
    const eyeBtn = el(`${prefix}-eye-btn`);

    if (nameEl) nameEl.textContent = res.cardName || "ISO-DEP 智能卡";
    if (noEl) {
      const maskedNo = res.cardNumberMasked || res.cardNumber || "—";
      const fullNo = res.cardNumberFull || maskedNo;
      noEl.textContent = revealed ? fullNo : maskedNo;
    }
    if (balEl && noteEl) {
      if (res.hasOfflineBalance && res.balance) {
        balEl.hidden = false;
        balEl.textContent = res.balance;
        noteEl.textContent = res.balanceNote || "";
        noteEl.hidden = !res.balanceNote;
      } else {
        balEl.hidden = true;
        noteEl.textContent = res.balanceNote || "未开通脱机电子现金 · 主账户余额仅存银行端，NFC 无法离线读取";
        noteEl.hidden = false;
      }
    }
    if (uidEl) uidEl.textContent = revealed ? (res.uid || "—") : (res.uidMasked || res.uid || "—");
    if (expEl) expEl.textContent = revealed ? (res.expiry || "—") : (res.expiryMasked || res.expiry || "—");
    if (eyeBtn) {
      eyeBtn.setAttribute("aria-pressed", String(revealed));
      eyeBtn.setAttribute("aria-label", revealed ? "隐藏完整卡号与隐私信息" : "显示完整卡号与隐私信息");
      const iconOff = eyeBtn.querySelector(".eye-icon-off");
      const iconOn = eyeBtn.querySelector(".eye-icon-on");
      if (iconOff) iconOff.toggleAttribute("hidden", revealed);
      if (iconOn) iconOn.toggleAttribute("hidden", !revealed);
    }
  }

  function renderTransitLogsInto(prefix, logsId, logs) {
    const logsEl = el(logsId);
    if (!logsEl) return;
    logsEl.replaceChildren();
    const arr = Array.isArray(logs) ? logs : [];
    if (arr.length === 0) {
      const empty = document.createElement("p");
      empty.className = "micro-note";
      empty.textContent = "该卡片未公开或暂无最近脱机刷卡流水记录";
      logsEl.append(empty);
      return;
    }
    const state = transitViews[prefix];
    const expanded = Boolean(state?.logsExpanded);
    const visible = expanded ? arr : arr.slice(0, 3);
    for (const log of visible) {
      const row = document.createElement("div");
      row.className = "transit-log-row";
      row.innerHTML =
        `<div><strong>${escapeHtml(log.type)}</strong><span class="micro-note">${escapeHtml(log.time)}</span></div>` +
        `<strong class="${log.isTopUp ? "amt-in" : "amt-out"}">${escapeHtml(log.amount)}</strong>`;
      logsEl.append(row);
    }
    if (arr.length > 3) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "transit-logs-toggle";
      toggle.textContent = expanded ? "收起流水 ▴" : `展开全部 ${arr.length} 条流水 ▾`;
      toggle.addEventListener("click", () => {
        if (state) state.logsExpanded = !state.logsExpanded;
        emitHaptic?.(false);
        renderTransitLogsInto(prefix, logsId, arr);
      });
      logsEl.append(toggle);
    }
  }

  const boundTransitPrefixes = new Set();

  function bindTransitPrivacyControls(prefix) {
    if (boundTransitPrefixes.has(prefix)) return;
    boundTransitPrefixes.add(prefix);
    el(`${prefix}-eye-btn`)?.addEventListener("click", () => {
      const state = transitViews[prefix];
      if (!state?.data) return;
      state.revealed = !state.revealed;
      emitHaptic?.(false);
      paintTransitView(prefix);
    });

    el(`${prefix}-no`)?.addEventListener("click", () => {
      const state = transitViews[prefix];
      if (!state?.data || !state.data.hasCardNumber) return;
      if (!state.revealed) {
        state.revealed = true;
        emitHaptic?.(false);
        paintTransitView(prefix);
        return;
      }
      const digits = String(state.data.cardNumberFull || "").replace(/\s+/g, "");
      if (digits) {
        bridge?.copyText?.(digits);
        showToast("已复制完整卡号", false);
      }
    });
  }

  bindTransitPrivacyControls("rt");

  function buildTransitCardName(res) {
    if (!res) return "智能卡";
    let base = String(res.cardName || "").trim();
    base = base.split(" · ")[0].replace(/\s*\((?:PBOC|T-Union|EMV)\)\s*/gi, "").trim();
    if (!base) base = res.cardKind === "bank" ? "银行卡" : "交通卡";
    const num = String(res.cardNumberMasked || res.cardNumber || "").replace(/\s+/g, "");
    const tailMatch = num.match(/(\d{4})$/);
    if (tailMatch) return `${base} (${tailMatch[1]})`.slice(0, 48);
    return base.slice(0, 48);
  }

  function renderReadTransitCard(res) {
    const box = el("read-transit-card");
    if (!box) return;
    const fillBtn = el("rt-fill-form");
    if (!res || !res.ok) {
      transitViews.rt.data = null;
      transitViews.rt.revealed = false;
      transitViews.rt.logsExpanded = false;
      box.hidden = true;
      if (fillBtn) fillBtn.hidden = true;
      return;
    }
    transitViews.rt.data = res;
    transitViews.rt.revealed = false;
    transitViews.rt.logsExpanded = false;
    box.hidden = false;
    paintTransitView("rt");
    renderTransitLogsInto("rt", "rt-logs", res.logs);
    if (fillBtn) fillBtn.hidden = !res.uid;
  }

  el("rt-fill-form")?.addEventListener("click", () => {
    const res = transitViews.rt.data;
    if (!res || !res.uid) return;
    emitHaptic?.(false);
    onFillTransitToForm?.(res, buildTransitCardName(res));
  });

  function clearTransitQueryUi() {
    renderReadTransitCard(null);
  }

  return {
    paintTransitView,
    renderTransitLogsInto,
    bindTransitPrivacyControls,
    buildTransitCardName,
    renderReadTransitCard,
    clearTransitQueryUi,
  };
}
