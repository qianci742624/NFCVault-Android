/**
 * card_editor_appearance.mjs — Card Appearance Controls, Live Preview & Custom Background Visual Editor.
 * Unidirectional DAG Level 2 (extracted from card_editor_controller.mjs in v3.4.0 build 401).
 */
import { bridge } from "./nfc.mjs";
import { logError } from "./storage.mjs";
import {
  CARD_THEME_HEX,
  DEFAULT_BG_STYLE,
  applyCardBgStyle,
  applyCardThemeVisual,
  bgUrlFor,
  getGlyphBitmapUrl,
  isHexColor,
  isLightHex,
  normalizeBgStyle,
  normalizeCardPattern,
  resolveCardGlyph,
} from "./app_state.mjs";

export function createCardEditorAppearance(ctx) {
  const {
    el,
    appState,
    syncBackInterceptor,
    updateClearButtonState,
    setFormStatus,
    setEditStatus,
    openColorPicker,
  } = ctx;

  let editSwatch = "copper";
  let editPattern = "none";
  let editBgFile = "";
  let editBgStyle = { ...DEFAULT_BG_STYLE };
  let editTempBgFiles = [];
  let bgEditorTarget = null;
  let bgEditorDraft = { ...DEFAULT_BG_STYLE };

  function previewThumbStyle(imgEl, rawStyle) {
    if (!imgEl) return;
    const st = normalizeBgStyle(rawStyle);
    imgEl.style.opacity = (st.opacity / 100).toFixed(2);
    imgEl.style.objectPosition = `${st.posX.toFixed(1)}% ${st.posY.toFixed(1)}%`;
    imgEl.style.transform = st.scale !== 100 ? `scale(${(st.scale / 100).toFixed(2)})` : "";
    imgEl.style.filter = st.blur > 0 ? `blur(${Math.min(4, st.blur * 0.4)}px)` : "";
  }

  function renderCreateBgPreview() { updateClearButtonState(); }

  function renderEditBgPreview() {
    const img = el("edit-bg-preview");
    const placeholder = el("edit-bg-placeholder");
    const pickBtn = el("edit-bg-pick");
    const adjustBtn = el("edit-bg-adjust");
    const clearBtn = el("edit-bg-clear");
    const thumb = el("edit-bg-thumb");
    if (!img || !pickBtn) return;
    const hasBg = Boolean(editBgFile);
    if (hasBg) {
      img.src = bgUrlFor(editBgFile);
      img.hidden = false;
      previewThumbStyle(img, editBgStyle);
    } else {
      img.removeAttribute("src");
      img.hidden = true;
      img.style.opacity = "";
      img.style.objectPosition = "";
      img.style.transform = "";
      img.style.filter = "";
    }
    if (placeholder) placeholder.hidden = hasBg;
    if (thumb) thumb.dataset.hasBg = String(hasBg);
    pickBtn.textContent = hasBg ? "更换图片" : "选择图片";
    if (adjustBtn) adjustBtn.hidden = !hasBg;
    if (clearBtn) clearBtn.hidden = !hasBg;
    updateEditAppearanceDot();
  }

  el("edit-bg-pick")?.addEventListener("click", () => {
    bridge?.pickCardImage("edit");
  });

  el("edit-bg-adjust")?.addEventListener("click", () => {
    if (editBgFile) openBgEditor("edit");
  });

  el("edit-bg-thumb")?.addEventListener("click", () => {
    if (editBgFile) openBgEditor("edit");
    else bridge?.pickCardImage("edit");
  });

  el("edit-bg-clear")?.addEventListener("click", () => {
    editBgFile = "";
    editBgStyle = { ...DEFAULT_BG_STYLE };
    renderEditBgPreview();
  });

  function setSliderProgress(inputEl, value) {
    if (!inputEl) return;
    const min = Number(inputEl.min || 0);
    const max = Number(inputEl.max || 100);
    const pct = max > min ? ((value - min) / (max - min)) * 100 : 0;
    inputEl.style.setProperty("--pct", `${Math.min(100, Math.max(0, pct)).toFixed(2)}%`);
  }

  function syncBgEditorUi() {
    const st = normalizeBgStyle(bgEditorDraft);
    const opEl = el("bg-slider-opacity");
    const scEl = el("bg-slider-scale");
    const srEl = el("bg-slider-scrim");
    const blEl = el("bg-slider-blur");
    opEl.value = String(st.opacity);
    setSliderProgress(opEl, st.opacity);
    el("bg-val-opacity").textContent = `${Math.round(st.opacity)}%`;
    scEl.value = String(st.scale);
    setSliderProgress(scEl, st.scale);
    el("bg-val-scale").textContent = `${Math.round(st.scale)}%`;
    srEl.value = String(st.scrim);
    setSliderProgress(srEl, st.scrim);
    el("bg-val-scrim").textContent = `${Math.round(st.scrim)}%`;
    blEl.value = String(st.blur);
    setSliderProgress(blEl, st.blur);
    el("bg-val-blur").textContent = `${st.blur}px`;
    el("bg-pure-toggle").checked = st.hideName;
    for (const btn of document.querySelectorAll("#bg-ink-seg .bg-ink-btn")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.ink === st.ink));
    }
    applyCardBgStyle(el("bg-editor-card"), el("bg-editor-img"), el("bg-editor-scrim"), st, true);
  }

  function openBgEditor(target) {
    const file = target === "edit" ? editBgFile : appState.createBgFile;
    if (!file) return;
    bgEditorDraft = normalizeBgStyle(target === "edit" ? editBgStyle : appState.createBgStyle);
    const theme = target === "edit" ? editSwatch : appState.selectedSwatch;
    const name = (target === "edit" ? el("edit-name").value : el("card-name").value).trim() || "卡片名称";
    bgEditorTarget = target;
    applyCardThemeVisual(el("bg-editor-card"), theme || "copper");
    el("bg-editor-name").textContent = name;
    el("bg-editor-img").src = bgUrlFor(file);
    syncBgEditorUi();
    appState.bgEditorOpen = true;
    el("bg-editor-backdrop").classList.add("is-open");
    el("bg-editor-backdrop").setAttribute("aria-hidden", "false");
    el("bg-editor-sheet").scrollTop = 0;
    el("bg-editor-sheet").classList.add("is-open");
    el("bg-editor-sheet").setAttribute("aria-hidden", "false");
    syncBackInterceptor();
  }

  function closeBgEditor(commit = true) {
    if (!appState.bgEditorOpen) return;
    if (commit) {
      const clean = normalizeBgStyle(bgEditorDraft);
      if (bgEditorTarget === "edit") {
        editBgStyle = clean;
        renderEditBgPreview();
      } else if (bgEditorTarget === "create") {
        appState.createBgStyle = clean;
        renderCreateBgPreview();
      }
    }
    appState.bgEditorOpen = false;
    bgEditorTarget = null;
    el("bg-editor-backdrop").classList.remove("is-open");
    el("bg-editor-backdrop").setAttribute("aria-hidden", "true");
    el("bg-editor-sheet").classList.remove("is-open");
    el("bg-editor-sheet").setAttribute("aria-hidden", "true");
    syncBackInterceptor();
  }

  el("bg-editor-backdrop").addEventListener("click", () => closeBgEditor(true));
  el("bg-editor-close").addEventListener("click", () => closeBgEditor(true));
  el("bg-editor-done").addEventListener("click", () => closeBgEditor(true));
  el("bg-editor-reset").addEventListener("click", () => {
    bgEditorDraft = { ...DEFAULT_BG_STYLE };
    syncBgEditorUi();
  });

  el("bg-slider-opacity").addEventListener("input", (e) => { bgEditorDraft.opacity = Number(e.target.value); syncBgEditorUi(); });
  el("bg-slider-scale").addEventListener("input", (e) => { bgEditorDraft.scale = Number(e.target.value); syncBgEditorUi(); });
  el("bg-slider-scrim").addEventListener("input", (e) => { bgEditorDraft.scrim = Number(e.target.value); syncBgEditorUi(); });
  el("bg-slider-blur").addEventListener("input", (e) => { bgEditorDraft.blur = Number(e.target.value); syncBgEditorUi(); });
  el("bg-pure-toggle").addEventListener("change", (e) => { bgEditorDraft.hideName = e.target.checked; syncBgEditorUi(); });
  for (const btn of document.querySelectorAll("#bg-ink-seg .bg-ink-btn")) {
    btn.addEventListener("click", () => {
      bgEditorDraft.ink = btn.dataset.ink;
      syncBgEditorUi();
    });
  }

  // Drag directly on #bg-editor-card to reposition image focal point (posX / posY)
  (() => {
    const card = el("bg-editor-card");
    let active = false, sx = 0, sy = 0, baseX = 50, baseY = 50;
    const startDrag = (clientX, clientY) => {
      active = true;
      sx = clientX;
      sy = clientY;
      baseX = bgEditorDraft.posX;
      baseY = bgEditorDraft.posY;
    };
    const moveDrag = (clientX, clientY) => {
      if (!active) return;
      const rect = card.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const dxPct = ((clientX - sx) / rect.width) * 125;
      const dyPct = ((clientY - sy) / rect.height) * 125;
      bgEditorDraft.posX = Math.min(100, Math.max(0, baseX - dxPct));
      bgEditorDraft.posY = Math.min(100, Math.max(0, baseY - dyPct));
      syncBgEditorUi();
    };
    const endDrag = () => { active = false; };

    card.addEventListener("touchstart", (e) => {
      if (e.touches.length !== 1) return;
      e.preventDefault();
      startDrag(e.touches[0].clientX, e.touches[0].clientY);
    }, { passive: false });
    card.addEventListener("touchmove", (e) => {
      if (!active || e.touches.length !== 1) return;
      e.preventDefault();
      moveDrag(e.touches[0].clientX, e.touches[0].clientY);
    }, { passive: false });
    card.addEventListener("touchend", endDrag, { passive: true });
    card.addEventListener("touchcancel", endDrag, { passive: true });

    card.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      startDrag(e.clientX, e.clientY);
    });
    window.addEventListener("mousemove", (e) => {
      if (active) moveDrag(e.clientX, e.clientY);
    });
    window.addEventListener("mouseup", endDrag);
  })();

  function setEditSwatch(theme) {
    editSwatch = theme || "copper";
    const isCustom = isHexColor(editSwatch);
    for (const s of document.querySelectorAll("#edit-swatches button.swatch")) {
      const selected = !isCustom && s.dataset.themeCard === editSwatch;
      s.classList.toggle("is-selected", selected);
      s.setAttribute("aria-pressed", String(selected));
    }
    const picker = el("edit-custom-color-swatch");
    if (picker) {
      picker.classList.toggle("is-custom-active", isCustom);
      picker.classList.toggle("is-selected", isCustom);
      picker.setAttribute("aria-pressed", String(isCustom));
      if (isCustom) {
        picker.style.background = editSwatch;
        picker.style.color = isLightHex(editSwatch) ? "#1f2328" : "#ffffff";
      } else {
        picker.style.background = "";
        picker.style.color = "#ffffff";
      }
    }
    updateEditAppearanceDot();
  }

  function updateEditAppearanceDot() {
    const dot = el("edit-app-preview-dot");
    if (dot) {
      if (editBgFile) {
        dot.style.removeProperty("--card-color");
        dot.style.background = "";
        dot.style.backgroundImage = `url("${bgUrlFor(editBgFile)}")`;
        dot.removeAttribute("data-theme-card");
        dot.removeAttribute("data-card-theme");
      } else {
        dot.style.backgroundImage = "";
        dot.style.background = "";
        applyCardThemeVisual(dot, editSwatch || "copper");
        if (!isHexColor(editSwatch)) {
          dot.dataset.themeCard = editSwatch || "copper";
        } else {
          dot.removeAttribute("data-theme-card");
        }
      }
    }

    const preview = el("edit-live-card-preview");
    if (!preview) return;
    const hasBg = Boolean(editBgFile);
    const liveName = (el("edit-name")?.value || "").trim() || "卡片名称";
    const livePatternText = (el("edit-pattern-text")?.value || "").trim();
    const pat = normalizeCardPattern(editPattern);
    preview.classList.toggle("has-custom-bg", hasBg);
    applyCardThemeVisual(preview, editSwatch || "copper");
    preview.dataset.cardPattern = pat;

    const nameEl = el("edit-live-card-name");
    if (nameEl) nameEl.textContent = liveName;

    const metaEl = el("edit-live-card-meta");
    if (metaEl) {
      const badgeText = el("edit-kind-badge")?.textContent || "NFC";
      metaEl.textContent = hasBg ? `${badgeText} · 自定义卡面（点此调构图）` : `${badgeText} · 实时卡面预览`;
    }

    const bgImg = el("edit-live-bg-img");
    const bgScrim = el("edit-live-bg-scrim");
    const glyphImg = el("edit-live-glyph");
    if (bgImg && bgScrim) {
      if (hasBg) {
        bgImg.src = bgUrlFor(editBgFile);
        bgImg.hidden = false;
        bgScrim.hidden = false;
        applyCardBgStyle(preview, bgImg, bgScrim, editBgStyle, true);
      } else {
        bgImg.removeAttribute("src");
        bgImg.hidden = true;
        bgScrim.hidden = true;
        applyCardBgStyle(preview, bgImg, bgScrim, null, false);
      }
    }
    if (glyphImg) {
      if (pat === "glyph" && !hasBg) {
        try {
          const glyphSrc = getGlyphBitmapUrl(
            resolveCardGlyph({ name: liveName, patternText: livePatternText }),
            editSwatch || "copper",
            false
          );
          if (glyphSrc) {
            glyphImg.src = glyphSrc;
            glyphImg.hidden = false;
          } else {
            glyphImg.hidden = true;
          }
        } catch (err) {
          logError("edit.previewGlyph", err);
          glyphImg.hidden = true;
        }
      } else {
        glyphImg.removeAttribute("src");
        glyphImg.hidden = true;
      }
    }
  }

  for (const sw of document.querySelectorAll("#edit-swatches button.swatch[data-theme-card]")) {
    sw.addEventListener("click", () => setEditSwatch(sw.dataset.themeCard));
  }
  el("edit-custom-color-swatch")?.addEventListener("click", () => {
    const initial = isHexColor(editSwatch)
      ? editSwatch
      : (CARD_THEME_HEX[editSwatch] || "#1677ff");
    openColorPicker?.({
      title: "自定义卡片颜色",
      initialHex: initial,
      previewText: (el("edit-name")?.value || "").trim() || "NFC 卡片",
      onConfirm: (picked) => setEditSwatch(picked),
    });
  });

  function setEditPattern(pat) {
    editPattern = normalizeCardPattern(pat);
    for (const btn of document.querySelectorAll("#edit-pattern-seg .edit-pattern-btn")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.pattern === editPattern));
    }
    const wrap = el("edit-pattern-text-wrap");
    if (wrap) wrap.hidden = editPattern !== "glyph";
    updateEditAppearanceDot();
  }
  for (const btn of document.querySelectorAll("#edit-pattern-seg .edit-pattern-btn")) {
    btn.addEventListener("click", () => setEditPattern(btn.dataset.pattern));
  }
  el("edit-pattern-text")?.addEventListener("input", () => updateEditAppearanceDot());
  el("edit-name")?.addEventListener("input", () => updateEditAppearanceDot());
  el("edit-live-card-preview")?.addEventListener("click", () => {
    if (editBgFile) openBgEditor("edit");
  });

  function loadForCard(card) {
    editTempBgFiles = [];
    editBgFile = card.bgImage || "";
    editBgStyle = normalizeBgStyle(card.bgStyle);
    setEditSwatch(card.theme || "copper");
    setEditPattern(card.pattern || "none");
    el("edit-pattern-text").value = card.patternText || "";
    renderEditBgPreview();
  }

  function resetOnClose(committed = false) {
    if (!committed) {
      for (const tmp of editTempBgFiles) bridge?.deleteCardImage(tmp);
    }
    editTempBgFiles = [];
    editBgFile = "";
  }

  function getDraftState() {
    const finalBg = editBgFile || "";
    return {
      swatch: editSwatch,
      pattern: editPattern,
      patternText: editPattern === "glyph" ? [...el("edit-pattern-text").value.trim()].slice(0, 2).join("") : "",
      bgImage: finalBg,
      bgStyle: finalBg ? normalizeBgStyle(editBgStyle) : null,
      tempBgFiles: [...editTempBgFiles],
    };
  }

  function handleCardImagePicked(info) {
    if (!info || info.cancelled) return;
    if (!info.ok || !info.fileName) {
      if (info.target === "edit") setEditStatus("图片读取失败，请重试", true);
      else setFormStatus("图片读取失败，请重试", true);
      return;
    }

    if (info.target === "edit") {
      editTempBgFiles.push(info.fileName);
      editBgFile = info.fileName;
      renderEditBgPreview();
      if (appState.bgEditorOpen && bgEditorTarget === "edit") {
        el("bg-editor-img").src = bgUrlFor(editBgFile);
        syncBgEditorUi();
      } else if (appState.editSheetOpen) {
        openBgEditor("edit");
      }
    } else {
      if (appState.createBgFile) bridge?.deleteCardImage(appState.createBgFile);
      appState.createBgFile = info.fileName;
      renderCreateBgPreview();
    }
  }

  return {
    previewThumbStyle,
    renderCreateBgPreview,
    renderEditBgPreview,
    setSliderProgress,
    syncBgEditorUi,
    openBgEditor,
    closeBgEditor,
    setEditSwatch,
    updateEditAppearanceDot,
    setEditPattern,
    loadForCard,
    resetOnClose,
    getDraftState,
    handleCardImagePicked,
  };
}
