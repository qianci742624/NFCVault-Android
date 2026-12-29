/**
 * color_picker.mjs — In-app Material You color picker bottom sheet
 * (replaces Android WebView's native <input type="color"> dialog).
 * Unidirectional DAG Level 2: imports ONLY ./app_state.mjs.
 */
import { CARD_THEME_META, isHexColor, isLightHex } from "./app_state.mjs";

const clamp01 = (n) => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));

export function normalizeHexInput(raw) {
  const clean = String(raw || "").trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(clean)) {
    const exp = clean.split("").map((c) => c + c).join("");
    return `#${exp.toLowerCase()}`;
  }
  if (/^[0-9a-f]{6}$/i.test(clean)) return `#${clean.toLowerCase()}`;
  return "";
}

export function hexToRgb(hex) {
  const norm = normalizeHexInput(hex) || "#1677ff";
  return {
    r: parseInt(norm.slice(1, 3), 16),
    g: parseInt(norm.slice(3, 5), 16),
    b: parseInt(norm.slice(5, 7), 16),
  };
}

export function rgbToHex(r, g, b) {
  const ch = (v) => Math.min(255, Math.max(0, Math.round(v))).toString(16).padStart(2, "0");
  return `#${ch(r)}${ch(g)}${ch(b)}`;
}

export function rgbToHsv(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : d / max;
  return { h, s, v: max };
}

export function hsvToRgb(h, s, v) {
  const hh = ((Number(h) || 0) % 360 + 360) % 360;
  const ss = clamp01(s);
  const vv = clamp01(v);
  const c = vv * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = vv - c;
  let r = 0, g = 0, b = 0;
  if (hh < 60) [r, g, b] = [c, x, 0];
  else if (hh < 120) [r, g, b] = [x, c, 0];
  else if (hh < 180) [r, g, b] = [0, c, x];
  else if (hh < 240) [r, g, b] = [0, x, c];
  else if (hh < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return {
    r: Math.round((r + m) * 255),
    g: Math.round((g + m) * 255),
    b: Math.round((b + m) * 255),
  };
}

const DEFAULT_PICKER_PRESETS = Object.freeze([
  "#b5633a", "#24262b", "#2b6e5d", "#32618c", "#1677ff",
  "#07c160", "#d13b47", "#5856d6", "#d97724", "#0f8f9e",
  "#e3d6bc", "#e7e6e1",
]);

export function createColorPickerController(ctx) {
  const { el, appState, syncBackInterceptor, emitHaptic } = ctx;
  const dialog = el("color-picker-dialog");
  if (!dialog) {
    return {
      open: () => {},
      close: () => {},
      isOpen: () => false,
    };
  }

  const titleEl = el("color-picker-title");
  const closeBtn = el("color-picker-close");
  const cancelBtn = el("color-picker-cancel");
  const confirmBtn = el("color-picker-confirm");
  const previewCard = el("color-picker-preview-card");
  const previewLabel = el("color-picker-preview-label");
  const previewHex = el("color-picker-preview-hex");
  const svPad = el("color-picker-sv");
  const svThumb = el("color-picker-sv-thumb");
  const hueBar = el("color-picker-hue");
  const hueThumb = el("color-picker-hue-thumb");
  const presetsWrap = el("color-picker-presets");
  const hexInput = el("color-picker-hex");
  const rgbEl = el("color-picker-rgb");
  const errEl = el("color-picker-error");

  let hsv = { h: 214, s: 0.91, v: 1 };
  let activeHex = "#1677ff";
  let onConfirmCb = null;
  let onCancelCb = null;
  let downOutside = false;

  function renderPresets(list) {
    if (!presetsWrap) return;
    presetsWrap.replaceChildren();
    const items = Array.isArray(list) && list.length ? list : DEFAULT_PICKER_PRESETS;
    for (const c of items) {
      const hex = normalizeHexInput(c);
      if (!hex) continue;
      const meta = CARD_THEME_META.find((m) => m.hex.toLowerCase() === hex);
      const b = document.createElement("button");
      b.type = "button";
      b.className = "cp-preset-dot";
      b.dataset.colorHex = hex;
      b.style.setProperty("--cp-dot", hex);
      b.setAttribute("aria-label", meta ? meta.label : hex.toUpperCase());
      b.title = meta ? `${meta.label} ${hex.toUpperCase()}` : hex.toUpperCase();
      if (isLightHex(hex)) b.classList.add("is-light");
      b.addEventListener("click", () => {
        setFromHex(hex, true);
        emitHaptic?.(false);
      });
      presetsWrap.append(b);
    }
  }

  function renderUI(syncHexField = true) {
    const rgb = hsvToRgb(hsv.h, hsv.s, hsv.v);
    activeHex = rgbToHex(rgb.r, rgb.g, rgb.b);
    const pureHueRgb = hsvToRgb(hsv.h, 1, 1);
    const pureHueHex = rgbToHex(pureHueRgb.r, pureHueRgb.g, pureHueRgb.b);

    if (svPad) svPad.style.setProperty("--cp-hue", pureHueHex);
    if (svThumb) {
      svThumb.style.left = `${(hsv.s * 100).toFixed(2)}%`;
      svThumb.style.top = `${((1 - hsv.v) * 100).toFixed(2)}%`;
      svThumb.style.background = activeHex;
    }
    if (hueThumb) {
      hueThumb.style.left = `${((hsv.h / 360) * 100).toFixed(2)}%`;
      hueThumb.style.background = pureHueHex;
    }
    if (previewCard) {
      previewCard.style.background = activeHex;
      previewCard.dataset.ink = isLightHex(activeHex) ? "dark" : "light";
    }
    if (previewHex) previewHex.textContent = activeHex.toUpperCase();
    if (rgbEl) rgbEl.textContent = `RGB ${rgb.r}, ${rgb.g}, ${rgb.b}`;
    if (syncHexField && hexInput) {
      hexInput.value = activeHex.slice(1).toUpperCase();
    }
    if (errEl) {
      errEl.textContent = "";
      errEl.hidden = true;
    }
    if (hexInput) hexInput.classList.remove("is-invalid");
    if (presetsWrap) {
      for (const dot of presetsWrap.querySelectorAll(".cp-preset-dot")) {
        const match = dot.dataset.colorHex === activeHex;
        dot.classList.toggle("is-selected", match);
        dot.setAttribute("aria-pressed", String(match));
      }
    }
  }

  function setFromHex(hex, syncHexField = true) {
    const norm = normalizeHexInput(hex);
    if (!norm) return false;
    const rgb = hexToRgb(norm);
    hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
    renderUI(syncHexField);
    return true;
  }

  function bindDragPad(node, onMove) {
    if (!node) return;
    let pointerId = null;
    const applyPointer = (e) => {
      const r = node.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const x = clamp01((e.clientX - r.left) / r.width);
      const y = clamp01((e.clientY - r.top) / r.height);
      onMove(x, y);
    };
    node.addEventListener("pointerdown", (e) => {
      if (e.button && e.button !== 0) return;
      pointerId = e.pointerId;
      node.setPointerCapture?.(pointerId);
      e.preventDefault();
      applyPointer(e);
    });
    node.addEventListener("pointermove", (e) => {
      if (e.pointerId !== pointerId) return;
      e.preventDefault();
      applyPointer(e);
    });
    const end = (e) => {
      if (e.pointerId !== pointerId) return;
      pointerId = null;
    };
    node.addEventListener("pointerup", end);
    node.addEventListener("pointercancel", end);
  }

  bindDragPad(svPad, (x, y) => {
    hsv.s = x;
    hsv.v = 1 - y;
    renderUI(true);
  });
  bindDragPad(hueBar, (x) => {
    hsv.h = Math.min(359.9, x * 360);
    renderUI(true);
  });

  hexInput?.addEventListener("input", () => {
    const raw = hexInput.value.trim();
    const cleaned = raw.replace(/[^0-9a-fA-F#]/g, "");
    if (cleaned !== raw) hexInput.value = cleaned;
    const bare = cleaned.replace(/^#/, "");
    if (bare.length === 6) {
      const norm = normalizeHexInput(bare);
      if (norm) {
        const rgb = hexToRgb(norm);
        hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
        renderUI(false);
        return;
      }
    }
    if (bare.length > 0 && bare.length < 6) {
      if (errEl) { errEl.textContent = "请输入 6 位十六进制色值"; errEl.hidden = false; }
      hexInput.classList.add("is-invalid");
    } else if (bare.length === 0) {
      if (errEl) { errEl.textContent = ""; errEl.hidden = true; }
      hexInput.classList.remove("is-invalid");
    }
  });

  hexInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleConfirm();
    }
  });

  function close(invokeCancel = false) {
    const cb = invokeCancel ? onCancelCb : null;
    onConfirmCb = null;
    onCancelCb = null;
    appState.colorPickerOpen = false;
    if (dialog.open) dialog.close();
    syncBackInterceptor?.();
    cb?.();
  }

  function handleConfirm() {
    const raw = (hexInput?.value || "").trim();
    const norm = raw ? normalizeHexInput(raw) : activeHex;
    if (!norm || !isHexColor(norm)) {
      if (errEl) { errEl.textContent = "请输入有效的 6 位色值（如 1677FF）"; errEl.hidden = false; }
      hexInput?.classList.add("is-invalid");
      hexInput?.focus();
      return;
    }
    const cb = onConfirmCb;
    close(false);
    emitHaptic?.(false);
    cb?.(norm.toLowerCase());
  }

  function open({ title = "自定义颜色", initialHex = "#1677ff", previewText = "NFC 卡片", presets = null, onConfirm = null, onCancel = null } = {}) {
    if (titleEl) titleEl.textContent = title;
    if (previewLabel) previewLabel.textContent = previewText;
    onConfirmCb = typeof onConfirm === "function" ? onConfirm : null;
    onCancelCb = typeof onCancel === "function" ? onCancel : null;
    renderPresets(presets);
    setFromHex(normalizeHexInput(initialHex) || "#1677ff", true);
    appState.colorPickerOpen = true;
    if (!dialog.open) dialog.showModal();
    syncBackInterceptor?.();
  }

  closeBtn?.addEventListener("click", () => close(true));
  cancelBtn?.addEventListener("click", () => close(true));
  confirmBtn?.addEventListener("click", handleConfirm);
  dialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    close(true);
  });

  const isOutside = (e) => {
    const r = dialog.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  dialog.addEventListener("pointerdown", (e) => {
    downOutside = e.target === dialog && isOutside(e);
  });
  dialog.addEventListener("click", (e) => {
    const shouldClose = downOutside && e.target === dialog && isOutside(e);
    downOutside = false;
    if (shouldClose) close(true);
  });

  return {
    open,
    close: () => close(true),
    isOpen: () => Boolean(dialog.open),
  };
}
