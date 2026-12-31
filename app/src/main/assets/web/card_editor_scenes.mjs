/**
 * card_editor_scenes.mjs — Context-Aware Edit Forms (URL / Media Re-Parse / App Launch / Tel-SMS / Auto-Task).
 * Unidirectional DAG Level 2 (refactored in v3.4.0 build 402: auto-matches card type with zero noisy tab bars).
 */
import { bridge } from "./nfc.mjs";
import { resolveMusicCardTarget } from "./lab.mjs";
import { renderAutoStepRows } from "./pro_scenes.mjs";
import {
  APP_LAUNCH_PRESETS,
  AUTO_PRESETS,
  buildCommCardUri,
  parseCommCardUri,
} from "./pro_pure.mjs";

const MEDIA_SCHEME_RE = /^(?:orpheus|qqmusic|spotify|bilibili):/i;
const MEDIA_HOST_RE = /(?:^|\/\/)(?:[^/]*\.)?(?:music\.163\.com|163cn\.tv|y\.qq\.com|open\.spotify\.com|spotify\.link|bilibili\.com|b23\.tv)(?:[/?#]|$)/i;
const QUICK_APP_SCHEME_RE = /^(?:alipays?:\/\/platformapi\/startapp|weixin:\/\/scanqrcode|wechat:\/\/)/i;

export function detectUrlEditScene(urlVal, aarVal) {
  const u = String(urlVal || "").trim();
  const a = String(aarVal || "").trim();
  if (u && parseCommCardUri(u)) return "comm";
  if ((!u && a) || QUICK_APP_SCHEME_RE.test(u)) return "app";
  if (u && (MEDIA_SCHEME_RE.test(u) || MEDIA_HOST_RE.test(u))) return "media";
  return "url";
}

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

  function setEditUrlScene(scene) {
    const mode = getEditModeType();
    const next = ["url", "app", "comm", "media"].includes(scene) ? scene : "url";
    editUrlScene = next;

    const appWrap = el("edit-app-presets-wrap");
    const commPanel = el("edit-comm-panel");
    const mediaWrap = el("edit-media-reparse-wrap");
    const aarWrap = el("edit-aar-wrap");
    const aarPrimarySlot = el("edit-url-aar-primary-slot");
    const moreBody = el("edit-more-fields-body");
    const urlLabel = el("edit-url-label");
    const urlInput = el("edit-url");

    if (appWrap) appWrap.hidden = next !== "app";
    if (commPanel) commPanel.hidden = next !== "comm";
    if (mediaWrap) mediaWrap.hidden = next !== "media";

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
      } else if (next === "media") {
        urlLabel.textContent = "影音直达深链 / 网址";
        urlInput.placeholder = "orpheus:// / qqmusic:// / spotify: / https://";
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
      }
      if (el("edit-kind-badge")) el("edit-kind-badge").textContent = editCommMode === "sms" ? "短信" : "拨号";
    } else if (el("edit-kind-badge") && mode === "url") {
      const hasAar = Boolean((el("edit-aar")?.value || "").trim());
      const hasUrl = Boolean((urlInput?.value || "").trim());
      el("edit-kind-badge").textContent = next === "media"
        ? "影音"
        : ((next === "app" || (!hasUrl && hasAar)) ? "APP" : "URL");
    }
    syncEditMoreSummary();
    updateEditAppearanceDot();
  }

  el("edit-media-reparse-btn")?.addEventListener("click", () => {
    const raw = (el("edit-media-reparse-input")?.value || "").trim();
    if (!raw) {
      setEditStatus("请先粘贴影音分享链接或文案", true);
      return;
    }
    const resolved = resolveMusicCardTarget(raw);
    if (!resolved || !resolved.finalUri) {
      setEditStatus("未识别到有效的影音链接，请检查分享内容", true);
      return;
    }
    if (el("edit-url")) el("edit-url").value = resolved.finalUri;
    if (resolved.aarPkg && el("edit-aar")) el("edit-aar").value = resolved.aarPkg;
    if (resolved.extractedTitle && el("edit-name")) {
      el("edit-name").value = resolved.extractedTitle.slice(0, 48);
    }
    if (el("edit-media-reparse-input")) el("edit-media-reparse-input").value = "";
    setEditStatus(resolved.note || "已解析并填入新影音链接", false);
    syncEditMoreSummary();
    updateEditAppearanceDot();
    emitHaptic?.(false);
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
  el("edit-uid")?.addEventListener("input", () => syncEditMoreSummary());
  el("edit-group")?.addEventListener("input", () => syncEditMoreSummary());

  function collectValidEditAutoSteps() {
    return editAutoSteps
      .map((s) => ({ type: String(s.type || "toast"), value1: String(s.value1 || "").trim(), value2: String(s.value2 || "").trim() }))
      .filter((s) => s.value1.length > 0);
  }

  function renderEditAutoSteps() {
    renderAutoStepRows(el("edit-auto-steps-list"), editAutoSteps, {
      onRerender: renderEditAutoSteps,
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
    if (el("edit-media-reparse-input")) el("edit-media-reparse-input").value = "";
    const commParsed = parseCommCardUri(urlVal);
    if (el("edit-comm-phone")) el("edit-comm-phone").value = commParsed?.phone || "";
    if (el("edit-comm-body")) el("edit-comm-body").value = commParsed?.body || "";
    setEditUrlScene(detectUrlEditScene(urlVal, aarVal));
  }

  function loadForAutoModel(steps) {
    editAutoSteps = (Array.isArray(steps) && steps.length > 0)
      ? steps.map((s) => ({ ...s }))
      : [{ type: "volume_media", value1: "50", value2: "" }];
    renderEditAutoSteps();
    setEditUrlScene("url");
  }

  function resetNonUrlMode() {
    editAutoSteps = [];
    setEditUrlScene("url");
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
