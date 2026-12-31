/**
 * pro_scenes.mjs — Inline Read-Page Scenario Builders & Multi-Step Local Automation Builder.
 * Unidirectional DAG Level 2 (extracted from pro_tools.mjs in v3.1.0 build 349).
 */
import { bridge } from "./nfc.mjs";
import { readLocalPref, writeLocalPref } from "./storage.mjs";
import { generateCardId, normalizeBluetoothMac, validateBluetoothDeviceName } from "./app_state.mjs";
import {
  APP_LAUNCH_PRESETS,
  AUTO_PRESETS,
  AUTO_STEP_TYPES,
  PAYMENT_PROVIDER_CONFIG,
  buildCommCardUri,
  buildFilamentTagPayload,
  buildIceRecords,
  buildPaymentLinkUri,
  buildQuickLinkUri,
  isUnsafeWebOrActionUrl,
  parseCommCardUri,
  summarizeAutoSteps,
} from "./pro_pure.mjs";

const SCENE_EXPANDED_KEY = "nfcvault-scene-expanded";

export function renderAutoStepRows(listEl, steps, { onMutate, onRerender } = {}) {
  if (!listEl) return;
  listEl.replaceChildren();
  steps.forEach((step, idx) => {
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
      onRerender?.();
    });
    const del = document.createElement("button");
    del.type = "button";
    del.className = "mini-action";
    del.textContent = "删除";
    del.disabled = steps.length <= 1;
    del.addEventListener("click", () => {
      steps.splice(idx, 1);
      onRerender?.();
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
      valControl.addEventListener("change", () => { step.value1 = valControl.value; onMutate?.(); });
    } else {
      valControl = document.createElement("input");
      valControl.type = step.type === "volume_media" || step.type === "delay" ? "number" : "text";
      valControl.placeholder = meta.ph;
      valControl.value = step.value1 || "";
      valControl.addEventListener("input", () => { step.value1 = valControl.value; onMutate?.(); });
    }

    card.append(head, valControl);
    if (step.type === "broadcast") {
      const val2 = document.createElement("input");
      val2.type = "text";
      val2.placeholder = "可选附加参数 payload（将作为 extra 传入广播）";
      val2.value = step.value2 || "";
      val2.addEventListener("input", () => { step.value2 = val2.value; onMutate?.(); });
      card.append(val2);
    }
    listEl.append(card);
  });
}

export function createProScenesController(ctx) {
  const {
    el,
    showToast,
    setFormStatus,
    getActiveNameInput,
    emitHaptic,
    makeCardShell,
    onInlineFormMutated,
  } = ctx;

  const activeNameEl = () => (getActiveNameInput ? getActiveNameInput() : el("card-name"));

  function reportSceneError(msg) {
    setFormStatus?.(msg, true);
    showToast(msg, true);
    return null;
  }

  let navAppKey = "amap";
  let moveModeKey = "tel";
  let homeModeKey = "shortcut";
  let appPresetKey = "";
  let qlModeKey = "search";

  function applySceneGridExpanded(expanded, persist = false) {
    const section = el("scene-tpl-section");
    const wrap = el("scene-tpl-collapse");
    const grid = el("scene-tpl-grid");
    const btn = el("scene-tpl-toggle");
    if (!grid || !btn) return;
    section?.classList.toggle("is-collapsed", !expanded);
    wrap?.classList.toggle("is-collapsed", !expanded);
    wrap?.setAttribute("aria-hidden", String(!expanded));
    grid.classList.toggle("is-collapsed", !expanded);
    btn.setAttribute("aria-expanded", String(expanded));
    btn.textContent = expanded ? "隐藏 ▴" : "展开 ▾";
    if (persist) writeLocalPref(SCENE_EXPANDED_KEY, expanded ? "1" : "0");
  }

  (() => {
    const savedExpanded = readLocalPref(SCENE_EXPANDED_KEY, "0") === "1";
    applySceneGridExpanded(savedExpanded, false);
    el("scene-tpl-toggle")?.addEventListener("click", () => {
      const grid = el("scene-tpl-grid");
      const next = grid ? grid.classList.contains("is-collapsed") : false;
      emitHaptic?.(false);
      applySceneGridExpanded(next, true);
    });
  })();

  el("tpl-app-presets")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-app-preset]");
    if (!btn) return;
    const key = btn.dataset.appPreset;
    const p = APP_LAUNCH_PRESETS[key];
    if (!p) return;
    appPresetKey = key;
    for (const b of el("tpl-app-presets").querySelectorAll("button[data-app-preset]")) {
      b.classList.toggle("is-active", b.dataset.appPreset === key);
    }
    const nm = activeNameEl();
    if (nm) nm.value = p.name;
    if (el("tpl-app-uri")) el("tpl-app-uri").value = p.uri;
    if (el("tpl-app-pkg")) el("tpl-app-pkg").value = p.pkg;
    emitHaptic?.(false);
    onInlineFormMutated?.();
  });

  function buildAppLaunchCard(overrideName = "") {
    const name = String(overrideName || activeNameEl()?.value || "").trim() || "App 快捷启动";
    const uri = (el("tpl-app-uri")?.value || "").trim();
    const pkg = (el("tpl-app-pkg")?.value || "").trim();
    if (!uri && !pkg) {
      return reportSceneError("请至少填写直达深链或 Android 应用包名");
    }
    const recs = uri ? [{ type: "url", value1: uri }] : [];
    const b64 = bridge?.encodeMultiNdef?.(JSON.stringify(recs), pkg) || "";
    if (!b64) {
      return reportSceneError("编码失败，请检查深链或包名格式（包名需含小数点）");
    }
    const presetTheme = APP_LAUNCH_PRESETS[appPresetKey]?.theme || "alipay";
    return makeCardShell({
      name,
      kind: "url",
      summary: uri ? (pkg ? `${uri} · AAR:${pkg}` : uri) : `启动应用 · ${pkg}`,
      payloadText: uri,
      aarPkg: pkg,
      ndefBase64: b64,
      theme: presetTheme,
    });
  }

  el("tpl-nav-app-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-nav-app]");
    if (!btn) return;
    navAppKey = btn.dataset.navApp;
    for (const b of el("tpl-nav-app-seg").querySelectorAll("button[data-nav-app]")) {
      const on = b.dataset.navApp === navAppKey;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    emitHaptic?.(false);
  });

  function buildCarNavCard(overrideName = "") {
    const dest = (el("tpl-nav-dest")?.value || "").trim();
    const coordsRaw = (el("tpl-nav-coords")?.value || "").trim().replace(/，/g, ",");
    const parts = coordsRaw ? coordsRaw.split(",").map((s) => s.trim()) : [];
    const hasCoords = parts.length === 2 && parts[0].length > 0 && parts[1].length > 0 && Number.isFinite(Number(parts[0])) && Number.isFinite(Number(parts[1]));
    if (!dest && !hasCoords) {
      return reportSceneError("请输入目的地名称或经纬度坐标");
    }
    let uri = "";
    let aar = "";
    let labelPrefix = "车载导航";
    if (navAppKey === "amap") {
      labelPrefix = "高德导航";
      if (hasCoords) {
        uri = `https://uri.amap.com/navigation?to=${parts[1]},${parts[0]},${encodeURIComponent(dest || "目的地")}&mode=car&policy=1&src=NFCVault&callnative=1`;
      } else {
        uri = `https://uri.amap.com/search?keyword=${encodeURIComponent(dest)}&src=NFCVault&callnative=1`;
      }
    } else if (navAppKey === "baidu") {
      labelPrefix = "百度导航";
      aar = "com.baidu.BaiduMap";
      if (hasCoords) {
        uri = `baidumap://map/navi?location=${parts[0]},${parts[1]}&query=${encodeURIComponent(dest || "目的地")}&coord_type=gcj02&src=NFCVault`;
      } else {
        uri = `baidumap://map/navi?query=${encodeURIComponent(dest)}&src=NFCVault`;
      }
    } else if (navAppKey === "google") {
      labelPrefix = "Google 地图导航";
      uri = hasCoords
        ? `https://www.google.com/maps/dir/?api=1&destination=${parts[0]},${parts[1]}&travelmode=driving`
        : `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dest)}&travelmode=driving`;
    } else {
      labelPrefix = "Apple 地图导航";
      uri = hasCoords
        ? `https://maps.apple.com/?daddr=${parts[0]},${parts[1]}&dirflg=d`
        : `https://maps.apple.com/?daddr=${encodeURIComponent(dest)}&dirflg=d`;
    }
    const b64 = aar
      ? (bridge?.encodeMultiNdef?.(JSON.stringify([{ type: "url", value1: uri }]), aar) || "")
      : (bridge?.encodeNdef?.("url", uri, "") || "");
    if (!b64) {
      return reportSceneError("导航卡片编码失败");
    }
    const name = String(overrideName || activeNameEl()?.value || "").trim() || `导航 · ${dest || coordsRaw}`;
    return makeCardShell({
      name,
      kind: "url",
      summary: `${labelPrefix} · ${dest || coordsRaw}`,
      payloadText: uri,
      aarPkg: aar,
      ndefBase64: b64,
      theme: "glacier",
    });
  }

  function buildBtOobCard(overrideName = "") {
    const mac = (el("tpl-bt-mac")?.value || "").trim();
    const clean = normalizeBluetoothMac(mac);
    if (clean.length !== 12) {
      return reportSceneError("请输入 12 位十六进制蓝牙 MAC 地址（如 AA:BB:CC:DD:EE:FF）");
    }
    const btNameCheck = validateBluetoothDeviceName(el("tpl-bt-devname")?.value);
    if (!btNameCheck.ok) {
      return reportSceneError(btNameCheck.error);
    }
    const devName = btNameCheck.name;
    const b64 = bridge?.encodeMultiNdef?.(JSON.stringify([{ type: "bluetooth", value1: clean, value2: devName }]), "") || "";
    if (!b64) {
      return reportSceneError("蓝牙 OOB 编码失败");
    }
    const formattedMac = clean.replace(/(..)(?=.)/g, "$1:");
    const name = String(overrideName || activeNameEl()?.value || "").trim() || (devName ? `蓝牙 · ${devName}` : `蓝牙 ${formattedMac.slice(-5)}`);
    return makeCardShell({
      name,
      kind: "bluetooth",
      summary: `蓝牙配对 · ${devName ? `${devName} (${formattedMac})` : formattedMac}`,
      payloadText: formattedMac,
      btMac: formattedMac,
      btName: devName,
      ndefBase64: b64,
      theme: "indigo",
    });
  }

  el("tpl-move-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-move-mode]");
    if (!btn) return;
    moveModeKey = btn.dataset.moveMode;
    for (const b of el("tpl-move-seg").querySelectorAll("button[data-move-mode]")) {
      const on = b.dataset.moveMode === moveModeKey;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    if (el("tpl-move-sms-wrap")) el("tpl-move-sms-wrap").hidden = moveModeKey !== "sms";
    emitHaptic?.(false);
  });

  function buildMoveCarCard(overrideName = "") {
    const phone = (el("tpl-move-phone")?.value || "").trim();
    const body = (el("tpl-move-body")?.value || "").trim();
    const built = buildCommCardUri({ mode: moveModeKey, phone, body });
    if (!built.ok) {
      return reportSceneError(built.error);
    }
    const uri = built.uri;
    const b64 = bridge?.encodeNdef?.("url", uri, "") || "";
    if (!b64) {
      return reportSceneError("联系卡片编码失败");
    }
    const name = String(overrideName || activeNameEl()?.value || "").trim() || (moveModeKey === "sms" ? `快捷短信 · ${phone}` : `快捷拨号 · ${phone}`);
    return makeCardShell({
      name,
      kind: "url",
      summary: moveModeKey === "sms" ? `短信 · ${phone}` : `拨号 · ${phone}`,
      payloadText: uri,
      ndefBase64: b64,
      theme: "amber",
    });
  }

  el("tpl-home-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-home-mode]");
    if (!btn) return;
    homeModeKey = btn.dataset.homeMode;
    for (const b of el("tpl-home-seg").querySelectorAll("button[data-home-mode]")) {
      const on = b.dataset.homeMode === homeModeKey;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    if (el("tpl-home-sc-wrap")) el("tpl-home-sc-wrap").hidden = homeModeKey !== "shortcut";
    if (el("tpl-home-wh-wrap")) el("tpl-home-wh-wrap").hidden = homeModeKey === "shortcut";
    emitHaptic?.(false);
  });

  function buildSmartHomeCard(overrideName = "") {
    let uri = "";
    let defaultName = "";
    if (homeModeKey === "shortcut") {
      const sc = (el("tpl-home-sc-name")?.value || "").trim();
      if (!sc) {
        return reportSceneError("请输入快捷指令名称");
      }
      uri = `shortcuts://run-shortcut?name=${encodeURIComponent(sc)}`;
      defaultName = `指令 · ${sc}`;
    } else {
      uri = (el("tpl-home-wh-url")?.value || "").trim();
      if (!uri) {
        return reportSceneError("请输入 Webhook 或自动化链接");
      }
      if (isUnsafeWebOrActionUrl(uri)) {
        return reportSceneError("不支持该协议类型的自动化链接");
      }
      defaultName = "智能家居场景";
    }
    const b64 = bridge?.encodeNdef?.("url", uri, "") || "";
    if (!b64) {
      return reportSceneError("智能家居卡片编码失败");
    }
    const name = String(overrideName || activeNameEl()?.value || "").trim() || defaultName;
    return makeCardShell({
      name,
      kind: "url",
      summary: uri,
      payloadText: uri,
      ndefBase64: b64,
      theme: "teal",
    });
  }

  // v3.1.0 D. Multi-Step Local Automation Card Builder (uses shared AUTO_STEP_TYPES & AUTO_PRESETS)
  let autoSteps = [{ type: "volume_media", value1: "50", value2: "" }];

  function renderAutoSteps() {
    renderAutoStepRows(el("auto-steps-list"), autoSteps, {
      onMutate: () => onInlineFormMutated?.(),
      onRerender: renderAutoSteps,
    });
  }

  el("auto-presets")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-auto-preset]");
    if (!btn) return;
    const p = AUTO_PRESETS[btn.dataset.autoPreset];
    if (!p) return;
    const nm = activeNameEl();
    if (nm) nm.value = p.name;
    autoSteps = p.steps.map((s) => ({ ...s }));
    renderAutoSteps();
    emitHaptic?.(false);
    onInlineFormMutated?.();
  });

  el("auto-add-step")?.addEventListener("click", () => {
    if (autoSteps.length >= 10) return reportSceneError("单张任务卡最多添加 10 步动作");
    autoSteps.push({ type: "toast", value1: "", value2: "" });
    renderAutoSteps();
  });

  function collectValidAutoSteps() {
    return autoSteps
      .map((s) => ({ type: s.type, value1: String(s.value1 || "").trim(), value2: String(s.value2 || "").trim() }))
      .filter((s) => s.value1.length > 0);
  }

  el("auto-test-btn")?.addEventListener("click", () => {
    const valid = collectValidAutoSteps();
    if (!valid.length) return reportSceneError("请至少填写一步有效动作");
    const title = (activeNameEl()?.value || "").trim() || "组合任务测试";
    bridge?.runAutomationStepsAsync?.(JSON.stringify(valid), title);
  });

  function buildAutoTaskCard(overrideName = "") {
    const valid = collectValidAutoSteps();
    if (!valid.length) {
      return reportSceneError("请至少填写一步有效动作");
    }
    const name = String(overrideName || activeNameEl()?.value || "").trim() || `组合任务 (${valid.length}步)`;
    const id = generateCardId();
    const triggerUri = `nfcvault://auto/${id}`;
    const b64 = bridge?.encodeNdef?.("url", triggerUri, "") || "";
    if (!b64) {
      return reportSceneError("组合任务 NDEF 编码失败");
    }
    const shell = makeCardShell({
      name,
      kind: "auto",
      summary: summarizeAutoSteps(valid),
      payloadText: triggerUri,
      ndefBase64: b64,
      theme: "obsidian",
    });
    shell.id = id;
    shell.autoSteps = valid;
    return shell;
  }

  renderAutoSteps();


  function syncPayLinkFields() {
    const provider = el("tpl-pay-provider")?.value || "paypal";
    const cfg = PAYMENT_PROVIDER_CONFIG[provider] || PAYMENT_PROVIDER_CONFIG.paypal;
    const fields = new Set(cfg.fields || []);
    const hasAmount = fields.has("amount");
    const hasCurrency = fields.has("currency");
    const hasNote = fields.has("note");
    if (el("tpl-pay-handle-label")) el("tpl-pay-handle-label").textContent = cfg.handleLabel;
    if (el("tpl-pay-handle")) el("tpl-pay-handle").placeholder = cfg.handlePh;
    if (el("tpl-pay-amount-label") && cfg.amountLabel) el("tpl-pay-amount-label").textContent = cfg.amountLabel;
    if (el("tpl-pay-amount-row")) el("tpl-pay-amount-row").hidden = !hasAmount && !hasCurrency;
    if (el("tpl-pay-amount-wrap")) el("tpl-pay-amount-wrap").hidden = !hasAmount;
    if (el("tpl-pay-currency-wrap")) el("tpl-pay-currency-wrap").hidden = !hasCurrency;
    if (el("tpl-pay-note-wrap")) el("tpl-pay-note-wrap").hidden = !hasNote;
    updatePayLinkPreview();
  }

  function updatePayLinkPreview() {
    const box = el("tpl-pay-preview");
    if (!box) return;
    const provider = el("tpl-pay-provider")?.value || "paypal";
    const handle = (el("tpl-pay-handle")?.value || "").trim();
    if (!handle) {
      box.hidden = true;
      box.textContent = "";
      box.classList.remove("is-error");
      return;
    }
    const built = buildPaymentLinkUri(provider, handle, {
      amount: el("tpl-pay-amount")?.value || "",
      currency: el("tpl-pay-currency")?.value || "",
      note: el("tpl-pay-note")?.value || "",
    });
    box.hidden = false;
    box.textContent = built.ok ? `将写入：${built.uri}` : built.error;
    box.classList.toggle("is-error", !built.ok);
  }

  function updateQuickLinkPreview() {
    const box = el("tpl-ql-preview");
    if (!box) return;
    const provider = qlModeKey === "social" ? (el("tpl-ql-platform")?.value || "youtube") : (el("tpl-ql-engine")?.value || "google");
    const val = (qlModeKey === "social" ? (el("tpl-ql-handle")?.value || "") : (el("tpl-ql-query")?.value || "")).trim();
    if (!val) {
      box.hidden = true;
      box.textContent = "";
      box.classList.remove("is-error");
      return;
    }
    const built = buildQuickLinkUri(qlModeKey, provider, val);
    box.hidden = false;
    box.textContent = built.ok ? `将写入：${built.uri}` : built.error;
    box.classList.toggle("is-error", !built.ok);
  }

  function updatePrintTagPreview() {
    const box = el("tpl-3d-preview");
    if (!box) return;
    const any = ["tpl-3d-name", "tpl-3d-brand", "tpl-3d-color", "tpl-3d-nozzle-min", "tpl-3d-nozzle-max", "tpl-3d-bed-min", "tpl-3d-bed-max", "tpl-3d-dia", "tpl-3d-density", "tpl-3d-weight"].some((id) => Boolean((el(id)?.value || "").trim()));
    if (!any) {
      box.hidden = true;
      box.textContent = "";
      box.classList.remove("is-error");
      return;
    }
    const built = buildFilamentTagPayload({
      material: el("tpl-3d-material")?.value || "PLA",
      name: el("tpl-3d-name")?.value || "",
      brand: el("tpl-3d-brand")?.value || "",
      color: el("tpl-3d-color")?.value || "",
      nozzleMin: el("tpl-3d-nozzle-min")?.value || "",
      nozzleMax: el("tpl-3d-nozzle-max")?.value || "",
      bedMin: el("tpl-3d-bed-min")?.value || "",
      bedMax: el("tpl-3d-bed-max")?.value || "",
      diameter: el("tpl-3d-dia")?.value || "",
      density: el("tpl-3d-density")?.value || "",
      weight: el("tpl-3d-weight")?.value || "",
    });
    box.hidden = false;
    box.textContent = built.ok ? `将写入文本：${built.text}` : built.error;
    box.classList.toggle("is-error", !built.ok);
  }

  el("tpl-pay-provider")?.addEventListener("change", () => {
    syncPayLinkFields();
    onInlineFormMutated?.();
  });
  for (const id of ["tpl-pay-handle", "tpl-pay-amount", "tpl-pay-currency", "tpl-pay-note"]) {
    el(id)?.addEventListener("input", updatePayLinkPreview);
  }
  for (const id of ["tpl-ql-engine", "tpl-ql-platform"]) {
    el(id)?.addEventListener("change", updateQuickLinkPreview);
  }
  for (const id of ["tpl-ql-query", "tpl-ql-handle"]) {
    el(id)?.addEventListener("input", updateQuickLinkPreview);
  }
  el("tpl-3d-material")?.addEventListener("change", updatePrintTagPreview);
  for (const id of ["tpl-3d-name", "tpl-3d-brand", "tpl-3d-color", "tpl-3d-nozzle-min", "tpl-3d-nozzle-max", "tpl-3d-bed-min", "tpl-3d-bed-max", "tpl-3d-dia", "tpl-3d-density", "tpl-3d-weight"]) {
    el(id)?.addEventListener("input", updatePrintTagPreview);
  }
  syncPayLinkFields();

  el("tpl-ql-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-ql-mode]");
    if (!btn) return;
    qlModeKey = btn.dataset.qlMode === "social" ? "social" : "search";
    for (const b of el("tpl-ql-seg").querySelectorAll("button[data-ql-mode]")) {
      const on = b.dataset.qlMode === qlModeKey;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    if (el("tpl-ql-search-wrap")) el("tpl-ql-search-wrap").hidden = qlModeKey !== "search";
    if (el("tpl-ql-social-wrap")) el("tpl-ql-social-wrap").hidden = qlModeKey !== "social";
    updateQuickLinkPreview();
    onInlineFormMutated?.();
    emitHaptic?.(false);
  });

  function buildPayLinkCard(overrideName = "") {
    const provider = el("tpl-pay-provider")?.value || "paypal";
    const handle = (el("tpl-pay-handle")?.value || "").trim();
    const built = buildPaymentLinkUri(provider, handle, {
      amount: el("tpl-pay-amount")?.value || "",
      currency: el("tpl-pay-currency")?.value || "",
      note: el("tpl-pay-note")?.value || "",
    });
    if (!built.ok) {
      return reportSceneError(built.error);
    }
    const b64 = bridge?.encodeNdef?.("url", built.uri, "") || "";
    if (!b64) return reportSceneError("付款链接 NDEF 编码失败，请检查链接格式");
    const cfg = PAYMENT_PROVIDER_CONFIG[provider] || PAYMENT_PROVIDER_CONFIG.paypal;
    const name = String(overrideName || activeNameEl()?.value || "").trim() || `${cfg.label} 收款`;
    return makeCardShell({ name, kind: "url", summary: built.uri, payloadText: built.uri, ndefBase64: b64, theme: "sand" });
  }

  function buildQuickLinkCard(overrideName = "") {
    const provider = qlModeKey === "social" ? (el("tpl-ql-platform")?.value || "youtube") : (el("tpl-ql-engine")?.value || "google");
    const val = qlModeKey === "social" ? (el("tpl-ql-handle")?.value || "") : (el("tpl-ql-query")?.value || "");
    const built = buildQuickLinkUri(qlModeKey, provider, val);
    if (!built.ok) {
      return reportSceneError(built.error);
    }
    const b64 = bridge?.encodeNdef?.("url", built.uri, "") || "";
    if (!b64) return reportSceneError("快捷链接 NDEF 编码失败，请检查输入");
    const defName = qlModeKey === "social" ? `${provider.toUpperCase()} 主页` : `搜索 · ${val.trim().slice(0, 14)}`;
    const name = String(overrideName || activeNameEl()?.value || "").trim() || defName;
    return makeCardShell({ name, kind: "url", summary: built.uri, payloadText: built.uri, ndefBase64: b64, theme: "glacier" });
  }

  function buildIceCard(overrideName = "") {
    const built = buildIceRecords({
      name: el("tpl-ice-name")?.value || "",
      medical: el("tpl-ice-medical")?.value || "",
      phone: el("tpl-ice-phone")?.value || "",
      note: el("tpl-ice-note")?.value || "",
    });
    if (!built.ok) {
      return reportSceneError(built.error);
    }
    const b64 = bridge?.encodeMultiNdef?.(JSON.stringify(built.records), "") || "";
    if (!b64) return reportSceneError("紧急信息卡片编码失败");
    const iceName = (el("tpl-ice-name")?.value || "").trim();
    const name = String(overrideName || activeNameEl()?.value || "").trim() || (iceName ? `ICE · ${iceName}` : "紧急联系卡");
    return makeCardShell({
      name,
      kind: "text",
      summary: built.summary,
      payloadText: built.records[0].value1,
      ndefBase64: b64,
      multiRecords: built.records,
      theme: "clay",
    });
  }

  function buildPrintTagCard(overrideName = "") {
    const built = buildFilamentTagPayload({
      material: el("tpl-3d-material")?.value || "PLA",
      name: el("tpl-3d-name")?.value || "",
      brand: el("tpl-3d-brand")?.value || "",
      color: el("tpl-3d-color")?.value || "",
      nozzleMin: el("tpl-3d-nozzle-min")?.value || "",
      nozzleMax: el("tpl-3d-nozzle-max")?.value || "",
      bedMin: el("tpl-3d-bed-min")?.value || "",
      bedMax: el("tpl-3d-bed-max")?.value || "",
      diameter: el("tpl-3d-dia")?.value || "",
      density: el("tpl-3d-density")?.value || "",
      weight: el("tpl-3d-weight")?.value || "",
    });
    if (!built.ok) {
      return reportSceneError(built.error);
    }
    const b64 = bridge?.encodeNdef?.("text", built.text, "") || "";
    if (!b64) return reportSceneError("3D 耗材标签编码失败");
    const defName = (el("tpl-3d-name")?.value || "").trim() || `${el("tpl-3d-material")?.value || "PLA"} 耗材`;
    const name = String(overrideName || activeNameEl()?.value || "").trim() || defName;
    return makeCardShell({
      name,
      kind: "text",
      summary: built.summary,
      payloadText: built.text,
      ndefBase64: b64,
      theme: "obsidian",
    });
  }

  function captureSceneDataForKey(sceneKey) {
    if (sceneKey === "car-nav") {
      return { navApp: navAppKey, dest: el("tpl-nav-dest")?.value || "", coords: el("tpl-nav-coords")?.value || "" };
    }
    if (sceneKey === "smart-home") {
      return { homeMode: homeModeKey, scName: el("tpl-home-sc-name")?.value || "", whUrl: el("tpl-home-wh-url")?.value || "" };
    }
    if (sceneKey === "pay-link") {
      return {
        provider: el("tpl-pay-provider")?.value || "paypal",
        handle: el("tpl-pay-handle")?.value || "",
        amount: el("tpl-pay-amount")?.value || "",
        currency: el("tpl-pay-currency")?.value || "",
        note: el("tpl-pay-note")?.value || "",
      };
    }
    if (sceneKey === "quick-link") {
      return {
        qlMode: qlModeKey,
        engine: el("tpl-ql-engine")?.value || "google",
        platform: el("tpl-ql-platform")?.value || "youtube",
        query: el("tpl-ql-query")?.value || "",
        handle: el("tpl-ql-handle")?.value || "",
      };
    }
    if (sceneKey === "ice-card") {
      return {
        name: el("tpl-ice-name")?.value || "",
        medical: el("tpl-ice-medical")?.value || "",
        phone: el("tpl-ice-phone")?.value || "",
        note: el("tpl-ice-note")?.value || "",
      };
    }
    if (sceneKey === "print-tag") {
      return {
        material: el("tpl-3d-material")?.value || "PLA",
        name: el("tpl-3d-name")?.value || "",
        brand: el("tpl-3d-brand")?.value || "",
        color: el("tpl-3d-color")?.value || "",
        nozzleMin: el("tpl-3d-nozzle-min")?.value || "",
        nozzleMax: el("tpl-3d-nozzle-max")?.value || "",
        bedMin: el("tpl-3d-bed-min")?.value || "",
        bedMax: el("tpl-3d-bed-max")?.value || "",
        diameter: el("tpl-3d-dia")?.value || "",
        density: el("tpl-3d-density")?.value || "",
        weight: el("tpl-3d-weight")?.value || "",
      };
    }
    return null;
  }

  function setNavAppKey(next) {
    navAppKey = ["amap", "baidu", "apple", "google"].includes(next) ? next : "amap";
    if (el("tpl-nav-app-seg")) {
      for (const b of el("tpl-nav-app-seg").querySelectorAll("button[data-nav-app]")) {
        const on = b.dataset.navApp === navAppKey;
        b.classList.toggle("is-active", on);
        b.setAttribute("aria-pressed", String(on));
      }
    }
  }

  function setMoveModeKey(next) {
    moveModeKey = next === "sms" ? "sms" : "tel";
    if (el("tpl-move-seg")) {
      for (const b of el("tpl-move-seg").querySelectorAll("button[data-move-mode]")) {
        const on = b.dataset.moveMode === moveModeKey;
        b.classList.toggle("is-active", on);
        b.setAttribute("aria-pressed", String(on));
      }
    }
    if (el("tpl-move-sms-wrap")) el("tpl-move-sms-wrap").hidden = moveModeKey !== "sms";
  }

  function setHomeModeKey(next) {
    homeModeKey = next === "webhook" ? "webhook" : "shortcut";
    if (el("tpl-home-seg")) {
      for (const b of el("tpl-home-seg").querySelectorAll("button[data-home-mode]")) {
        const on = b.dataset.homeMode === homeModeKey;
        b.classList.toggle("is-active", on);
        b.setAttribute("aria-pressed", String(on));
      }
    }
    if (el("tpl-home-sc-wrap")) el("tpl-home-sc-wrap").hidden = homeModeKey !== "shortcut";
    if (el("tpl-home-wh-wrap")) el("tpl-home-wh-wrap").hidden = homeModeKey === "shortcut";
  }

  function setQlModeKey(next) {
    qlModeKey = next === "social" ? "social" : "search";
    if (el("tpl-ql-seg")) {
      for (const b of el("tpl-ql-seg").querySelectorAll("button[data-ql-mode]")) {
        const on = b.dataset.qlMode === qlModeKey;
        b.classList.toggle("is-active", on);
        b.setAttribute("aria-pressed", String(on));
      }
    }
    if (el("tpl-ql-search-wrap")) el("tpl-ql-search-wrap").hidden = qlModeKey !== "search";
    if (el("tpl-ql-social-wrap")) el("tpl-ql-social-wrap").hidden = qlModeKey !== "social";
    updateQuickLinkPreview();
  }

  const SCENE_INPUT_IDS = [
    "tpl-app-uri", "tpl-app-pkg",
    "tpl-nav-dest", "tpl-nav-coords",
    "tpl-bt-mac", "tpl-bt-devname",
    "tpl-move-phone", "tpl-move-body",
    "tpl-home-sc-name", "tpl-home-wh-url",
    "tpl-pay-provider", "tpl-pay-handle", "tpl-pay-amount", "tpl-pay-currency", "tpl-pay-note",
    "tpl-ql-engine", "tpl-ql-platform", "tpl-ql-query", "tpl-ql-handle",
    "tpl-ice-name", "tpl-ice-medical", "tpl-ice-phone", "tpl-ice-note",
    "tpl-3d-material", "tpl-3d-name", "tpl-3d-brand", "tpl-3d-color",
    "tpl-3d-nozzle-min", "tpl-3d-nozzle-max", "tpl-3d-bed-min", "tpl-3d-bed-max",
    "tpl-3d-dia", "tpl-3d-density", "tpl-3d-weight",
  ];

  function captureSceneSnapshot() {
    const values = {};
    for (const id of SCENE_INPUT_IDS) {
      if (el(id)) values[id] = el(id).value;
    }
    return {
      values,
      navAppKey,
      moveModeKey,
      homeModeKey,
      qlModeKey,
      appPresetKey,
      autoSteps: autoSteps.map((s) => ({ ...s })),
      expanded: !el("scene-tpl-grid")?.classList.contains("is-collapsed"),
    };
  }

  function restoreSceneSnapshot(snap) {
    if (!snap) return;
    for (const [id, val] of Object.entries(snap.values || {})) {
      if (el(id)) el(id).value = val;
    }
    appPresetKey = snap.appPresetKey || "";
    if (el("tpl-app-presets")) {
      for (const b of el("tpl-app-presets").querySelectorAll("button[data-app-preset]")) {
        b.classList.toggle("is-active", Boolean(appPresetKey) && b.dataset.appPreset === appPresetKey);
      }
    }
    setNavAppKey(snap.navAppKey);
    setMoveModeKey(snap.moveModeKey);
    setHomeModeKey(snap.homeModeKey);
    setQlModeKey(snap.qlModeKey);
    autoSteps = Array.isArray(snap.autoSteps) && snap.autoSteps.length
      ? snap.autoSteps.map((s) => ({ ...s }))
      : [{ type: "volume_media", value1: "50", value2: "" }];
    renderAutoSteps();
    syncPayLinkFields();
    updateQuickLinkPreview();
    updatePrintTagPreview();
    applySceneGridExpanded(Boolean(snap.expanded), false);
  }

  function hydrateSceneForCard(sceneKey, card, model = {}) {
    const d = (card?.sceneData && typeof card.sceneData === "object") ? card.sceneData : {};
    if (sceneKey === "app-launch") {
      appPresetKey = "";
      if (el("tpl-app-presets")) {
        for (const b of el("tpl-app-presets").querySelectorAll("button[data-app-preset]")) {
          b.classList.remove("is-active");
        }
      }
      if (el("tpl-app-uri")) el("tpl-app-uri").value = model.url || "";
      if (el("tpl-app-pkg")) el("tpl-app-pkg").value = model.aarPkg || "";
      return;
    }
    if (sceneKey === "move-car") {
      const parsed = parseCommCardUri(model.url || card?.payloadText || "");
      setMoveModeKey(parsed?.mode || "tel");
      if (el("tpl-move-phone")) el("tpl-move-phone").value = parsed?.phone || "";
      if (el("tpl-move-body")) el("tpl-move-body").value = parsed?.body || "";
      return;
    }
    if (sceneKey === "bt-oob") {
      if (el("tpl-bt-mac")) el("tpl-bt-mac").value = model.btMac || "";
      if (el("tpl-bt-devname")) el("tpl-bt-devname").value = model.btName || "";
      return;
    }
    if (sceneKey === "auto-task") {
      autoSteps = Array.isArray(model.autoSteps) && model.autoSteps.length
        ? model.autoSteps.map((s) => ({ ...s }))
        : [{ type: "volume_media", value1: "50", value2: "" }];
      renderAutoSteps();
      return;
    }
    if (sceneKey === "car-nav") {
      setNavAppKey(d.navApp || "amap");
      if (el("tpl-nav-dest")) el("tpl-nav-dest").value = d.dest || "";
      if (el("tpl-nav-coords")) el("tpl-nav-coords").value = d.coords || "";
      return;
    }
    if (sceneKey === "smart-home") {
      const u = String(model.url || card?.payloadText || "");
      if (d.homeMode) {
        setHomeModeKey(d.homeMode);
        if (el("tpl-home-sc-name")) el("tpl-home-sc-name").value = d.scName || "";
        if (el("tpl-home-wh-url")) el("tpl-home-wh-url").value = d.whUrl || "";
      } else if (u.toLowerCase().startsWith("shortcuts://")) {
        setHomeModeKey("shortcut");
        const m = u.match(/[?&]name=([^&]+)/i);
        let sc = "";
        try { sc = m ? decodeURIComponent(m[1]) : ""; } catch { sc = m ? m[1] : ""; }
        if (el("tpl-home-sc-name")) el("tpl-home-sc-name").value = sc;
      } else {
        setHomeModeKey("webhook");
        if (el("tpl-home-wh-url")) el("tpl-home-wh-url").value = u;
      }
      return;
    }
    if (sceneKey === "pay-link") {
      if (el("tpl-pay-provider") && d.provider) el("tpl-pay-provider").value = d.provider;
      if (el("tpl-pay-handle")) el("tpl-pay-handle").value = d.handle || "";
      if (el("tpl-pay-amount")) el("tpl-pay-amount").value = d.amount || "";
      if (el("tpl-pay-currency")) el("tpl-pay-currency").value = d.currency || "";
      if (el("tpl-pay-note")) el("tpl-pay-note").value = d.note || "";
      syncPayLinkFields();
      return;
    }
    if (sceneKey === "quick-link") {
      setQlModeKey(d.qlMode || "search");
      if (el("tpl-ql-engine") && d.engine) el("tpl-ql-engine").value = d.engine;
      if (el("tpl-ql-platform") && d.platform) el("tpl-ql-platform").value = d.platform;
      if (el("tpl-ql-query")) el("tpl-ql-query").value = d.query || "";
      if (el("tpl-ql-handle")) el("tpl-ql-handle").value = d.handle || "";
      updateQuickLinkPreview();
      return;
    }
    if (sceneKey === "ice-card") {
      if (el("tpl-ice-name")) el("tpl-ice-name").value = d.name || "";
      if (el("tpl-ice-medical")) el("tpl-ice-medical").value = d.medical || "";
      if (el("tpl-ice-phone")) el("tpl-ice-phone").value = d.phone || "";
      if (el("tpl-ice-note")) el("tpl-ice-note").value = d.note || "";
      return;
    }
    if (sceneKey === "print-tag") {
      if (el("tpl-3d-material") && d.material) el("tpl-3d-material").value = d.material;
      if (el("tpl-3d-name")) el("tpl-3d-name").value = d.name || "";
      if (el("tpl-3d-brand")) el("tpl-3d-brand").value = d.brand || "";
      if (el("tpl-3d-color")) el("tpl-3d-color").value = d.color || "";
      if (el("tpl-3d-nozzle-min")) el("tpl-3d-nozzle-min").value = d.nozzleMin || "";
      if (el("tpl-3d-nozzle-max")) el("tpl-3d-nozzle-max").value = d.nozzleMax || "";
      if (el("tpl-3d-bed-min")) el("tpl-3d-bed-min").value = d.bedMin || "";
      if (el("tpl-3d-bed-max")) el("tpl-3d-bed-max").value = d.bedMax || "";
      if (el("tpl-3d-dia")) el("tpl-3d-dia").value = d.diameter || "";
      if (el("tpl-3d-density")) el("tpl-3d-density").value = d.density || "";
      if (el("tpl-3d-weight")) el("tpl-3d-weight").value = d.weight || "";
      updatePrintTagPreview();
    }
  }

  function buildInlineSceneCard(sceneKey, overrideName = "") {
    let built = null;
    if (sceneKey === "app-launch") built = buildAppLaunchCard(overrideName);
    else if (sceneKey === "car-nav") built = buildCarNavCard(overrideName);
    else if (sceneKey === "bt-oob") built = buildBtOobCard(overrideName);
    else if (sceneKey === "move-car") built = buildMoveCarCard(overrideName);
    else if (sceneKey === "smart-home") built = buildSmartHomeCard(overrideName);
    else if (sceneKey === "auto-task") built = buildAutoTaskCard(overrideName);
    else if (sceneKey === "pay-link") built = buildPayLinkCard(overrideName);
    else if (sceneKey === "quick-link") built = buildQuickLinkCard(overrideName);
    else if (sceneKey === "ice-card") built = buildIceCard(overrideName);
    else if (sceneKey === "print-tag") built = buildPrintTagCard(overrideName);
    if (built) {
      built.sceneKind = sceneKey;
      const sdata = captureSceneDataForKey(sceneKey);
      if (sdata) built.sceneData = sdata;
    }
    return built;
  }

  function hasInlineSceneInput(sceneKey) {
    if (sceneKey === "app-launch") return Boolean((el("tpl-app-uri")?.value || "").trim() || (el("tpl-app-pkg")?.value || "").trim());
    if (sceneKey === "car-nav") return Boolean((el("tpl-nav-dest")?.value || "").trim() || (el("tpl-nav-coords")?.value || "").trim());
    if (sceneKey === "bt-oob") return Boolean((el("tpl-bt-mac")?.value || "").trim() || (el("tpl-bt-devname")?.value || "").trim());
    if (sceneKey === "move-car") return Boolean((el("tpl-move-phone")?.value || "").trim() || (el("tpl-move-body")?.value || "").trim());
    if (sceneKey === "smart-home") return Boolean((el("tpl-home-sc-name")?.value || "").trim() || (el("tpl-home-wh-url")?.value || "").trim());
    if (sceneKey === "auto-task") return collectValidAutoSteps().length > 0;
    if (sceneKey === "pay-link") return Boolean((el("tpl-pay-handle")?.value || "").trim());
    if (sceneKey === "quick-link") return Boolean((el("tpl-ql-query")?.value || "").trim() || (el("tpl-ql-handle")?.value || "").trim());
    if (sceneKey === "ice-card") return ["tpl-ice-name", "tpl-ice-medical", "tpl-ice-phone", "tpl-ice-note"].some((id) => Boolean((el(id)?.value || "").trim()));
    if (sceneKey === "print-tag") return ["tpl-3d-name", "tpl-3d-brand", "tpl-3d-color", "tpl-3d-nozzle-min", "tpl-3d-nozzle-max", "tpl-3d-bed-min", "tpl-3d-bed-max", "tpl-3d-dia", "tpl-3d-density", "tpl-3d-weight"].some((id) => Boolean((el(id)?.value || "").trim()));
    return false;
  }

  function clearSceneInputs(toolKey) {
    if (toolKey === "app-launch") {
      appPresetKey = "";
      if (el("tpl-app-presets")) {
        for (const b of el("tpl-app-presets").querySelectorAll("button[data-app-preset]")) {
          b.classList.remove("is-active");
        }
      }
      if (el("tpl-app-uri")) el("tpl-app-uri").value = "";
      if (el("tpl-app-pkg")) el("tpl-app-pkg").value = "";
      return true;
    }
    if (toolKey === "car-nav") {
      if (el("tpl-nav-dest")) el("tpl-nav-dest").value = "";
      if (el("tpl-nav-coords")) el("tpl-nav-coords").value = "";
      return true;
    }
    if (toolKey === "bt-oob") {
      if (el("tpl-bt-mac")) el("tpl-bt-mac").value = "";
      if (el("tpl-bt-devname")) el("tpl-bt-devname").value = "";
      return true;
    }
    if (toolKey === "move-car") {
      if (el("tpl-move-phone")) el("tpl-move-phone").value = "";
      if (el("tpl-move-body")) el("tpl-move-body").value = "";
      return true;
    }
    if (toolKey === "smart-home") {
      if (el("tpl-home-sc-name")) el("tpl-home-sc-name").value = "";
      if (el("tpl-home-wh-url")) el("tpl-home-wh-url").value = "";
      return true;
    }
    if (toolKey === "auto-task") {
      autoSteps = [{ type: "volume_media", value1: "50", value2: "" }];
      renderAutoSteps();
      return true;
    }
    if (toolKey === "pay-link") {
      if (el("tpl-pay-handle")) el("tpl-pay-handle").value = "";
      if (el("tpl-pay-amount")) el("tpl-pay-amount").value = "";
      if (el("tpl-pay-currency")) el("tpl-pay-currency").value = "";
      if (el("tpl-pay-note")) el("tpl-pay-note").value = "";
      updatePayLinkPreview();
      return true;
    }
    if (toolKey === "quick-link") {
      if (el("tpl-ql-query")) el("tpl-ql-query").value = "";
      if (el("tpl-ql-handle")) el("tpl-ql-handle").value = "";
      updateQuickLinkPreview();
      return true;
    }
    if (toolKey === "ice-card") {
      for (const id of ["tpl-ice-name", "tpl-ice-medical", "tpl-ice-phone", "tpl-ice-note"]) {
        if (el(id)) el(id).value = "";
      }
      return true;
    }
    if (toolKey === "print-tag") {
      for (const id of ["tpl-3d-name", "tpl-3d-brand", "tpl-3d-color", "tpl-3d-nozzle-min", "tpl-3d-nozzle-max", "tpl-3d-bed-min", "tpl-3d-bed-max", "tpl-3d-dia", "tpl-3d-density", "tpl-3d-weight"]) {
        if (el(id)) el(id).value = "";
      }
      updatePrintTagPreview();
      return true;
    }
    return false;
  }

  return {
    applySceneGridExpanded,
    buildInlineSceneCard,
    hasInlineSceneInput,
    clearSceneInputs,
    getMoveMode: () => moveModeKey,
    getHomeMode: () => homeModeKey,
    getNavApp: () => navAppKey,
    getQuickLinkMode: () => qlModeKey,
    hasAutoSteps: () => collectValidAutoSteps().length > 0,
    captureSceneSnapshot,
    restoreSceneSnapshot,
    hydrateSceneForCard,
    captureSceneDataForKey,
    getAutoSteps: () => autoSteps.map((s) => ({ ...s })),
  };
}
