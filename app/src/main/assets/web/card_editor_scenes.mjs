/**
 * card_editor_scenes.mjs — Scene-Aware Edit Forms (URL / App Launch / Tel-SMS / Auto-Task).
 * Unidirectional DAG Level 2 (extracted from card_editor_controller.mjs in v3.4.0 build 401).
 */
import { bridge } from "./nfc.mjs";
import {
  APP_LAUNCH_PRESETS,
  AUTO_PRESETS,
  AUTO_STEP_TYPES,
  buildCommCardUri,
  parseCommCardUri,
} from "./pro_pure.mjs";

export function createCardEditorScenes(ctx) {
  const {
    el,
    emitHaptic,
    getEditModeType,
    setEditStatus,
    setEditSwatch,
    updateEditAppearanceDot,
  } = ctx;

  let editUrlScene = "url";
  let editCommMode = "tel";
  let editAutoSteps = [];

  function syncEditMoreSummary() {
    const mode = getEditModeType();
    const uidVal = (el("edit-uid")?.value || "").trim();
    const grpVal = (el("edit-group")?.value || "").trim();
    const aarVal = (el("edit-aar")?.value || "").trim();
    const parts = [];
    if (mode !== "uid" && uidVal) parts.push("UID");
    if (grpVal) parts.push(`#${grpVal}`);
    if (mode === "url" && editUrlScene !== "app" && aarVal) parts.push("AAR");
    if (el("edit-more-fields-summary")) {
      el("edit-more-fields-summary").textContent = parts.length
        ? `已填：${parts.join(" · ")}`
        : (mode === "uid" ? "分组标签等可选属性" : "卡号 UID、分组标签与可选包名");
    }
  }

  function syncEditCommToUrl() {
    if (getEditModeType() !== "url" || editUrlScene !== "comm") return;
    const phone = (el("edit-comm-phone")?.value || "").trim();
    const body = (el("edit-comm-body")?.value || "").trim();
    const built = buildCommCardUri({ mode: editCommMode, phone, body });
    if (built.ok && el("edit-url")) {
      el("edit-url").value = built.uri;
    } else if (!phone && el("edit-url")) {
      el("edit-url").value = "";
    }
    if (el("edit-kind-badge")) {
      el("edit-kind-badge").textContent = editCommMode === "sms" ? "短信" : "拨号";
    }
    updateEditAppearanceDot();
  }

  function setEditCommMode(mode, { syncUrl = true } = {}) {
    editCommMode = mode === "sms" ? "sms" : "tel";
    for (const b of document.querySelectorAll("#edit-comm-seg button[data-edit-comm]")) {
      const on = b.dataset.editComm === editCommMode;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    if (el("edit-comm-sms-wrap")) el("edit-comm-sms-wrap").hidden = editCommMode !== "sms";
    if (syncUrl) syncEditCommToUrl();
  }

  function setEditUrlScene(scene, { fromUser = false } = {}) {
    const mode = getEditModeType();
    const next = ["url", "app", "comm"].includes(scene) ? scene : "url";
    editUrlScene = next;
    for (const b of document.querySelectorAll("#edit-url-scene-bar button[data-edit-scene]")) {
      const on = b.dataset.editScene === next;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    const appWrap = el("edit-app-presets-wrap");
    const commPanel = el("edit-comm-panel");
    const aarWrap = el("edit-aar-wrap");
    const aarPrimarySlot = el("edit-url-aar-primary-slot");
    const moreBody = el("edit-more-fields-body");
    const urlLabel = el("edit-url-label");
    const urlInput = el("edit-url");

    if (appWrap) appWrap.hidden = next !== "app";
    if (commPanel) commPanel.hidden = next !== "comm";
    if (aarWrap && aarPrimarySlot && moreBody) {
      if (mode === "url" && next === "app") {
        aarWrap.hidden = false;
        aarPrimarySlot.append(aarWrap);
      } else {
        moreBody.append(aarWrap);
        aarWrap.hidden = mode !== "url";
      }
    }
    if (urlLabel && urlInput) {
      if (next === "app") {
        urlLabel.textContent = "可选：直达页面深链";
        urlInput.placeholder = "留空则仅启动目标 App（如 alipays:// 或 https://）";
      } else if (next === "comm") {
        urlLabel.textContent = "生成的协议 URI（实时同步）";
        urlInput.placeholder = "tel: 或 sms: 协议链接";
      } else {
        urlLabel.textContent = "链接 / 深链";
        urlInput.placeholder = "https:// 或应用深链（纯启动 App 可留空）";
      }
    }
    if (next === "comm") {
      const parsed = parseCommCardUri(urlInput?.value || "");
      if (parsed) {
        if (el("edit-comm-phone")) el("edit-comm-phone").value = parsed.phone;
        if (el("edit-comm-body")) el("edit-comm-body").value = parsed.body;
        setEditCommMode(parsed.mode, { syncUrl: false });
      } else if (fromUser) {
        setEditCommMode(editCommMode, { syncUrl: false });
      }
      if (el("edit-kind-badge")) el("edit-kind-badge").textContent = editCommMode === "sms" ? "短信" : "拨号";
    } else if (el("edit-kind-badge") && mode === "url") {
      const hasAar = Boolean((el("edit-aar")?.value || "").trim());
      const hasUrl = Boolean((urlInput?.value || "").trim());
      el("edit-kind-badge").textContent = (next === "app" || (!hasUrl && hasAar)) ? "APP" : "URL";
    }
    syncEditMoreSummary();
    updateEditAppearanceDot();
  }

  el("edit-url-scene-bar")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-edit-scene]");
    if (!btn) return;
    emitHaptic?.(false);
    setEditUrlScene(btn.dataset.editScene, { fromUser: true });
  });

  el("edit-app-presets")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-app-preset]");
    if (!btn) return;
    const p = APP_LAUNCH_PRESETS[btn.dataset.appPreset];
    if (!p) return;
    for (const b of el("edit-app-presets").querySelectorAll("button[data-app-preset]")) {
      b.classList.toggle("is-active", b === btn);
    }
    if (el("edit-url")) el("edit-url").value = p.uri;
    if (el("edit-aar")) el("edit-aar").value = p.pkg;
    if (el("edit-name") && !el("edit-name").value.trim()) el("edit-name").value = p.name;
    if (p.theme) setEditSwatch(p.theme);
    syncEditMoreSummary();
    emitHaptic?.(false);
  });

  el("edit-comm-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-edit-comm]");
    if (!btn) return;
    emitHaptic?.(false);
    setEditCommMode(btn.dataset.editComm, { syncUrl: true });
  });
  el("edit-comm-phone")?.addEventListener("input", () => syncEditCommToUrl());
  el("edit-comm-body")?.addEventListener("input", () => syncEditCommToUrl());
  el("edit-aar")?.addEventListener("input", () => syncEditMoreSummary());

  function collectValidEditAutoSteps() {
    return editAutoSteps
      .map((s) => ({ type: String(s.type || "toast"), value1: String(s.value1 || "").trim(), value2: String(s.value2 || "").trim() }))
      .filter((s) => s.value1.length > 0);
  }

  function renderEditAutoSteps() {
    const list = el("edit-auto-steps-list");
    if (!list) return;
    list.replaceChildren();
    editAutoSteps.forEach((step, idx) => {
      const card = document.createElement("div");
      card.className = "multi-rec-item";

      const head = document.createElement("div");
      head.className = "multi-rec-head";
      const sel = document.createElement("select");
      for (const opt of AUTO_STEP_TYPES) {
        const o = document.createElement("option");
        o.value = opt.value;
        o.textContent = `步骤 ${idx + 1} · ${opt.label}`;
        if (opt.value === step.type) o.selected = true;
        sel.append(o);
      }
      sel.addEventListener("change", () => {
        step.type = sel.value;
        if (step.type === "ringer_mode" && !["normal", "vibrate", "silent"].includes(step.value1)) {
          step.value1 = "vibrate";
        }
        renderEditAutoSteps();
      });
      const del = document.createElement("button");
      del.type = "button";
      del.className = "mini-action";
      del.textContent = "删除";
      del.disabled = editAutoSteps.length <= 1;
      del.addEventListener("click", () => {
        editAutoSteps.splice(idx, 1);
        renderEditAutoSteps();
      });
      head.append(sel, del);

      const meta = AUTO_STEP_TYPES.find((t) => t.value === step.type) || AUTO_STEP_TYPES[0];
      let valControl;
      if (step.type === "ringer_mode") {
        valControl = document.createElement("select");
        for (const [v, l] of [["normal", "正常响铃"], ["vibrate", "震动模式"], ["silent", "完全静音（需勿扰权限）"]]) {
          const o = document.createElement("option");
          o.value = v;
          o.textContent = l;
          if ((step.value1 || "vibrate") === v) o.selected = true;
          valControl.append(o);
        }
        step.value1 = valControl.value;
        valControl.addEventListener("change", () => { step.value1 = valControl.value; });
      } else {
        valControl = document.createElement("input");
        valControl.type = step.type === "volume_media" || step.type === "delay" ? "number" : "text";
        valControl.placeholder = meta.ph;
        valControl.value = step.value1 || "";
        valControl.addEventListener("input", () => { step.value1 = valControl.value; });
      }
      card.append(head, valControl);
      if (step.type === "broadcast") {
        const val2 = document.createElement("input");
        val2.type = "text";
        val2.placeholder = "可选附加参数 payload（将作为 extra 传入广播）";
        val2.value = step.value2 || "";
        val2.addEventListener("input", () => { step.value2 = val2.value; });
        card.append(val2);
      }
      list.append(card);
    });
  }

  el("edit-auto-presets")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-auto-preset]");
    if (!btn) return;
    const p = AUTO_PRESETS[btn.dataset.autoPreset];
    if (!p) return;
    editAutoSteps = p.steps.map((s) => ({ ...s }));
    if (el("edit-name") && !el("edit-name").value.trim()) el("edit-name").value = p.name;
    renderEditAutoSteps();
    emitHaptic?.(false);
  });

  el("edit-auto-add-step")?.addEventListener("click", () => {
    if (editAutoSteps.length >= 10) {
      setEditStatus("单张任务卡最多添加 10 步动作", true);
      return;
    }
    editAutoSteps.push({ type: "toast", value1: "", value2: "" });
    renderEditAutoSteps();
    emitHaptic?.(false);
  });

  el("edit-auto-test-btn")?.addEventListener("click", () => {
    const valid = collectValidEditAutoSteps();
    if (!valid.length) {
      setEditStatus("请至少填写一步有效动作", true);
      return;
    }
    const title = (el("edit-name")?.value || "").trim() || "组合任务测试";
    bridge?.runAutomationStepsAsync?.(JSON.stringify(valid), title);
  });

  function loadForUrlModel(urlVal, aarVal) {
    editAutoSteps = [];
    for (const b of document.querySelectorAll("#edit-app-presets button[data-app-preset]")) {
      b.classList.remove("is-active");
    }
    const commParsed = parseCommCardUri(urlVal);
    const initialScene = (!urlVal && aarVal) ? "app" : (commParsed ? "comm" : "url");
    if (el("edit-comm-phone")) el("edit-comm-phone").value = commParsed?.phone || "";
    if (el("edit-comm-body")) el("edit-comm-body").value = commParsed?.body || "";
    setEditUrlScene(initialScene, { fromUser: false });
  }

  function loadForAutoModel(steps) {
    editAutoSteps = (Array.isArray(steps) && steps.length > 0)
      ? steps.map((s) => ({ ...s }))
      : [{ type: "volume_media", value1: "50", value2: "" }];
    renderEditAutoSteps();
    setEditUrlScene("url", { fromUser: false });
  }

  function resetNonUrlMode() {
    editAutoSteps = [];
    setEditUrlScene("url", { fromUser: false });
  }

  function syncCommInputBeforeSubmit() {
    if (getEditModeType() !== "url" || editUrlScene !== "comm") return true;
    const commPhone = (el("edit-comm-phone")?.value || "").trim();
    const commBody = (el("edit-comm-body")?.value || "").trim();
    if (commPhone || !el("edit-url").value.trim()) {
      const built = buildCommCardUri({ mode: editCommMode, phone: commPhone, body: commBody });
      if (!built.ok) {
        setEditStatus(built.error, true);
        return false;
      }
      el("edit-url").value = built.uri;
    }
    return true;
  }

  return {
    syncEditMoreSummary,
    setEditUrlScene,
    collectValidEditAutoSteps,
    renderEditAutoSteps,
    loadForUrlModel,
    loadForAutoModel,
    resetNonUrlMode,
    syncCommInputBeforeSubmit,
  };
}
