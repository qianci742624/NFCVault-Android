/**
 * pro_scenes.mjs — Inline Read-Page Scenario Builders & Multi-Step Local Automation Builder.
 * Unidirectional DAG Level 2 (extracted from pro_tools.mjs in v3.1.0 build 349).
 */
import { bridge } from "./nfc.mjs";
import { generateCardId, normalizeBluetoothMac, validateBluetoothDeviceName } from "./app_state.mjs";
import {
  PAYMENT_PROVIDER_CONFIG,
  buildFilamentTagPayload,
  buildIceRecords,
  buildPaymentLinkUri,
  buildQuickLinkUri,
  isUnsafeWebOrActionUrl,
} from "./pro_pure.mjs";

const SCENE_EXPANDED_KEY = "nfcvault-scene-expanded";

const APP_LAUNCH_PRESETS = {
  alipay_scan: { name: "支付宝扫一扫", uri: "alipays://platformapi/startapp?saId=10000007", pkg: "com.eg.android.AlipayGphone", theme: "alipay" },
  alipay_pay:  { name: "支付宝付款码", uri: "alipays://platformapi/startapp?saId=20000056", pkg: "com.eg.android.AlipayGphone", theme: "alipay" },
  alipay_bus:  { name: "支付宝乘车码", uri: "alipays://platformapi/startapp?saId=200011235", pkg: "com.eg.android.AlipayGphone", theme: "alipay" },
  alipay_recv: { name: "支付宝收款码", uri: "alipays://platformapi/startapp?saId=20000123", pkg: "com.eg.android.AlipayGphone", theme: "alipay" },
  wechat_scan: { name: "微信扫一扫",   uri: "weixin://scanqrcode", pkg: "com.tencent.mm", theme: "wechat" },
};

export function createProScenesController(ctx) {
  const {
    el,
    showToast,
    setFormStatus,
    emitHaptic,
    makeCardShell,
    onInlineFormMutated,
  } = ctx;

  function reportSceneError(msg) {
    setFormStatus?.(msg, true);
    showToast(msg, true);
    return null;
  }

  let navAppKey = "amap_web";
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
    if (persist) {
      try { localStorage.setItem(SCENE_EXPANDED_KEY, expanded ? "1" : "0"); } catch (err) { console.warn("[NFCVault:pro.saveScene]", err); }
    }
  }

  (() => {
    let savedExpanded = false;
    try { savedExpanded = localStorage.getItem(SCENE_EXPANDED_KEY) === "1"; } catch (err) { console.warn("[NFCVault:pro.loadScene]", err); }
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
    if (el("card-name")) el("card-name").value = p.name;
    if (el("tpl-app-uri")) el("tpl-app-uri").value = p.uri;
    if (el("tpl-app-pkg")) el("tpl-app-pkg").value = p.pkg;
    emitHaptic?.(false);
    onInlineFormMutated?.();
  });

  function buildAppLaunchCard(overrideName = "") {
    const name = String(overrideName || el("card-name")?.value || "").trim() || "App 快捷启动";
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
    if (navAppKey === "amap_web") {
      labelPrefix = "高德通用导航";
      if (hasCoords) {
        uri = `https://uri.amap.com/navigation?to=${parts[1]},${parts[0]},${encodeURIComponent(dest || "目的地")}&mode=car&policy=1&src=NFCVault&callnative=1`;
      } else {
        uri = `https://uri.amap.com/search?keyword=${encodeURIComponent(dest)}&src=NFCVault&callnative=1`;
      }
    } else if (navAppKey === "amap") {
      labelPrefix = "高德直达导航";
      aar = "com.autonavi.minimap";
      if (hasCoords) {
        uri = `androidamap://navi?sourceApplication=NFCVault&poiname=${encodeURIComponent(dest || "目的地")}&lat=${parts[0]}&lon=${parts[1]}&dev=0&style=2`;
      } else {
        uri = `androidamap://keywordNavi?sourceApplication=NFCVault&keyword=${encodeURIComponent(dest)}&style=2`;
      }
    } else if (navAppKey === "baidu") {
      labelPrefix = "百度导航";
      aar = "com.baidu.BaiduMap";
      if (hasCoords) {
        uri = `baidumap://map/navi?location=${parts[0]},${parts[1]}&query=${encodeURIComponent(dest || "目的地")}&coord_type=gcj02&src=NFCVault`;
      } else {
        uri = `baidumap://map/navi?query=${encodeURIComponent(dest)}&src=NFCVault`;
      }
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
    const name = String(overrideName || el("card-name")?.value || "").trim() || `导航 · ${dest || coordsRaw}`;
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
    const name = String(overrideName || el("card-name")?.value || "").trim() || (devName ? `蓝牙 · ${devName}` : `蓝牙 ${formattedMac.slice(-5)}`);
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
    if (!phone) {
      return reportSceneError("请输入联系电话");
    }
    if (!/^\+?[0-9*# -]{3,24}$/.test(phone)) {
      return reportSceneError("联系电话格式无效（仅支持数字、+、*、#、空格与短横线）");
    }
    const cleanPhone = phone.replace(/[ -]/g, "");
    const body = (el("tpl-move-body")?.value || "").trim();
    const encodedSmsPhone = cleanPhone.replace(/#/g, "%23");
    const uri = moveModeKey === "sms"
      ? `sms:${encodedSmsPhone}${body ? `?body=${encodeURIComponent(body)}` : ""}`
      : `tel:${cleanPhone}`;
    const b64 = bridge?.encodeNdef?.("url", uri, "") || "";
    if (!b64) {
      return reportSceneError("联系卡片编码失败");
    }
    const name = String(overrideName || el("card-name")?.value || "").trim() || (moveModeKey === "sms" ? `快捷短信 · ${phone}` : `快捷拨号 · ${phone}`);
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
    const name = String(overrideName || el("card-name")?.value || "").trim() || defaultName;
    return makeCardShell({
      name,
      kind: "url",
      summary: uri,
      payloadText: uri,
      ndefBase64: b64,
      theme: "teal",
    });
  }

  // v3.1.0 D. Multi-Step Local Automation Card Builder
  // =========================================================================
  const AUTO_STEP_TYPES = [
    { value: "volume_media", label: "媒体音量 (%)", ph: "0 - 100，如 30" },
    { value: "ringer_mode", label: "铃声模式", ph: "normal / vibrate / silent" },
    { value: "open_app", label: "启动应用 (包名)", ph: "如 com.netease.cloudmusic" },
    { value: "open_url", label: "打开链接 / 深链", ph: "https:// 或应用 Scheme" },
    { value: "copy_text", label: "复制文本", ph: "要复制到剪贴板的文本" },
    { value: "toast", label: "弹出提示", ph: "提示文案，如：已开启睡前模式" },
    { value: "delay", label: "延时等待 (秒)", ph: "0.2 - 10，如 1.5" },
    { value: "broadcast", label: "发送广播 Action", ph: "Tasker/MacroDroid 广播 Action" },
  ];
  const AUTO_PRESETS = {
    bedtime: {
      name: "睡前模式",
      steps: [
        { type: "volume_media", value1: "15", value2: "" },
        { type: "ringer_mode", value1: "vibrate", value2: "" },
        { type: "toast", value1: "已切换睡前震动与低音量", value2: "" },
      ],
    },
    car: {
      name: "车载模式",
      steps: [
        { type: "volume_media", value1: "80", value2: "" },
        { type: "ringer_mode", value1: "normal", value2: "" },
        { type: "open_app", value1: "com.autonavi.minimap", value2: "" },
      ],
    },
    work: {
      name: "静音办公",
      steps: [
        { type: "ringer_mode", value1: "vibrate", value2: "" },
        { type: "volume_media", value1: "0", value2: "" },
        { type: "toast", value1: "已开启办公静音", value2: "" },
      ],
    },
  };
  let autoSteps = [{ type: "volume_media", value1: "50", value2: "" }];

  function renderAutoSteps() {
    const list = el("auto-steps-list");
    if (!list) return;
    list.replaceChildren();
    autoSteps.forEach((step, idx) => {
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
        renderAutoSteps();
      });
      const del = document.createElement("button");
      del.type = "button";
      del.className = "mini-action";
      del.textContent = "删除";
      del.disabled = autoSteps.length <= 1;
      del.addEventListener("click", () => {
        autoSteps.splice(idx, 1);
        renderAutoSteps();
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
        valControl.addEventListener("change", () => { step.value1 = valControl.value; onInlineFormMutated?.(); });
      } else {
        valControl = document.createElement("input");
        valControl.type = step.type === "volume_media" || step.type === "delay" ? "number" : "text";
        valControl.placeholder = meta.ph;
        valControl.value = step.value1 || "";
        valControl.addEventListener("input", () => { step.value1 = valControl.value; onInlineFormMutated?.(); });
      }

      card.append(head, valControl);
      if (step.type === "broadcast") {
        const val2 = document.createElement("input");
        val2.type = "text";
        val2.placeholder = "可选附加参数 payload（将作为 extra 传入广播）";
        val2.value = step.value2 || "";
        val2.addEventListener("input", () => { step.value2 = val2.value; onInlineFormMutated?.(); });
        card.append(val2);
      }
      list.append(card);
    });
  }

  el("auto-presets")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-auto-preset]");
    if (!btn) return;
    const p = AUTO_PRESETS[btn.dataset.autoPreset];
    if (!p) return;
    if (el("card-name")) el("card-name").value = p.name;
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
    const title = (el("card-name")?.value || "").trim() || "组合任务测试";
    bridge?.runAutomationStepsAsync?.(JSON.stringify(valid), title);
  });

  function buildAutoTaskCard(overrideName = "") {
    const valid = collectValidAutoSteps();
    if (!valid.length) {
      return reportSceneError("请至少填写一步有效动作");
    }
    const name = String(overrideName || el("card-name")?.value || "").trim() || `组合任务 (${valid.length}步)`;
    const id = generateCardId();
    const triggerUri = `nfcvault://auto/${id}`;
    const b64 = bridge?.encodeNdef?.("url", triggerUri, "") || "";
    if (!b64) {
      return reportSceneError("组合任务 NDEF 编码失败");
    }
    const stepLabels = valid.map((s) => {
      const m = AUTO_STEP_TYPES.find((t) => t.value === s.type);
      return m ? m.label.split(" ")[0] : s.type;
    });
    const shell = makeCardShell({
      name,
      kind: "auto",
      summary: `${valid.length} 步自动化 · ${stepLabels.slice(0, 3).join(" → ")}`,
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
      const fs = el("form-status");
      if (fs) { fs.textContent = built.error; fs.dataset.error = "true"; }
      return null;
    }
    const b64 = bridge?.encodeNdef?.("url", built.uri, "") || "";
    if (!b64) return reportSceneError("付款链接 NDEF 编码失败，请检查链接格式");
    const cfg = PAYMENT_PROVIDER_CONFIG[provider] || PAYMENT_PROVIDER_CONFIG.paypal;
    const name = String(overrideName || el("card-name")?.value || "").trim() || `${cfg.label} 收款`;
    return makeCardShell({ name, kind: "url", summary: built.uri, payloadText: built.uri, ndefBase64: b64, theme: "sand" });
  }

  function buildQuickLinkCard(overrideName = "") {
    const provider = qlModeKey === "social" ? (el("tpl-ql-platform")?.value || "youtube") : (el("tpl-ql-engine")?.value || "google");
    const val = qlModeKey === "social" ? (el("tpl-ql-handle")?.value || "") : (el("tpl-ql-query")?.value || "");
    const built = buildQuickLinkUri(qlModeKey, provider, val);
    if (!built.ok) {
      const fs = el("form-status");
      if (fs) { fs.textContent = built.error; fs.dataset.error = "true"; }
      return null;
    }
    const b64 = bridge?.encodeNdef?.("url", built.uri, "") || "";
    if (!b64) return reportSceneError("快捷链接 NDEF 编码失败，请检查输入");
    const defName = qlModeKey === "social" ? `${provider.toUpperCase()} 主页` : `搜索 · ${val.trim().slice(0, 14)}`;
    const name = String(overrideName || el("card-name")?.value || "").trim() || defName;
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
      const fs = el("form-status");
      if (fs) { fs.textContent = built.error; fs.dataset.error = "true"; }
      return null;
    }
    const b64 = bridge?.encodeMultiNdef?.(JSON.stringify(built.records), "") || "";
    if (!b64) return reportSceneError("紧急信息卡片编码失败");
    const iceName = (el("tpl-ice-name")?.value || "").trim();
    const name = String(overrideName || el("card-name")?.value || "").trim() || (iceName ? `ICE · ${iceName}` : "紧急联系卡");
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
      const fs = el("form-status");
      if (fs) { fs.textContent = built.error; fs.dataset.error = "true"; }
      return null;
    }
    const b64 = bridge?.encodeNdef?.("text", built.text, "") || "";
    if (!b64) return reportSceneError("3D 耗材标签编码失败");
    const defName = (el("tpl-3d-name")?.value || "").trim() || `${el("tpl-3d-material")?.value || "PLA"} 耗材`;
    const name = String(overrideName || el("card-name")?.value || "").trim() || defName;
    return makeCardShell({
      name,
      kind: "text",
      summary: built.summary,
      payloadText: built.text,
      ndefBase64: b64,
      theme: "obsidian",
    });
  }

  function buildInlineSceneCard(sceneKey, overrideName = "") {
    if (sceneKey === "app-launch") return buildAppLaunchCard(overrideName);
    if (sceneKey === "car-nav") return buildCarNavCard(overrideName);
    if (sceneKey === "bt-oob") return buildBtOobCard(overrideName);
    if (sceneKey === "move-car") return buildMoveCarCard(overrideName);
    if (sceneKey === "smart-home") return buildSmartHomeCard(overrideName);
    if (sceneKey === "auto-task") return buildAutoTaskCard(overrideName);
    if (sceneKey === "pay-link") return buildPayLinkCard(overrideName);
    if (sceneKey === "quick-link") return buildQuickLinkCard(overrideName);
    if (sceneKey === "ice-card") return buildIceCard(overrideName);
    if (sceneKey === "print-tag") return buildPrintTagCard(overrideName);
    return null;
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
  };
}
