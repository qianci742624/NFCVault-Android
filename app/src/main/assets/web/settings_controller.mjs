/**
 * settings_controller.mjs — Settings Sheet, Detail Navigation, Theme, Global Privacy, Vault Panel, Archive & Legal Modal.
 * Unidirectional DAG Level 2.
 */
import { setupAppearance } from "./appearance.mjs";
import { bridge, hwState } from "./nfc.mjs";
import { logError, validateCardEncoding } from "./storage.mjs";
import {
  SETTINGS_KEY,
  THEME_KEY,
  base64ByteLength,
  getDefaultCardPattern,
  getDefaultCardTheme,
  kindLabel,
  normalizeCardPattern,
  reconcileDuplicateCard,
} from "./app_state.mjs";

export function createSettingsController(ctx) {
  const {
    el,
    rootEl,
    appState,
    darkMedia,
    landscapeMedia,
    task,
    panel,
    showToast,
    emitHaptic,
    confirmTask,
    dismissTask,
    bindDialogBackdropClose,
    syncBackInterceptor,
    stopWriteAndScanBeforeTools,
    loadCards,
    commitCards,
    renderWallet,
    renderWriteSources,
    clearCreateForm,
    setFormStatus,
    selectTab,
    setDesiredEmulation,
    reconcileEmulation,
    changeUid,
    showShareQr,
    openColorPicker,
    onDefaultCardAppearanceChange,
    stopLabTools,
    getLabCtrl,
    getProToolsCtrl,
  } = ctx;

  let settingsHomeScroll = 0;
  let detailReturnTab = null;
  let detailReturnWasDrawer = false;
  let detailReturnScrollY = 0;
  let detailEnterRaf = 0;
  let detailEnterTimer = 0;
  let themeDetailPrewarmed = false;

  function prewarmThemeDetailOnce() {
    if (themeDetailPrewarmed || appState.detail !== null) return;
    const themePage = el("detail-0");
    if (!themePage || !themePage.hidden) return;
    themeDetailPrewarmed = true;
    themePage.classList.add("is-prewarming");
    themePage.hidden = false;
    void themePage.offsetHeight;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        themePage.classList.remove("is-prewarming");
        if (appState.detail !== "0") themePage.hidden = true;
      });
    });
  }

  function openDetail(button, opts = {}) {
    const nextDetail = button?.dataset.detail ?? null;
    if (appState.detail === null && nextDetail !== null) {
      settingsHomeScroll = landscapeMedia.matches ? el("settings-sheet").scrollTop : window.scrollY;
    }
    const returningToTab = nextDetail === null && !opts.skipReturn && detailReturnTab;
    const returningFromDrawer = nextDetail === null && !opts.skipReturn && detailReturnWasDrawer;
    if (nextDetail === null) {
      detailReturnTab = null;
      detailReturnWasDrawer = false;
    } else if (!opts.preserveReturn) {
      detailReturnTab = null;
      detailReturnWasDrawer = false;
    }

    if (detailEnterRaf) { cancelAnimationFrame(detailEnterRaf); detailEnterRaf = 0; }
    if (detailEnterTimer) { clearTimeout(detailEnterTimer); detailEnterTimer = 0; }

    appState.detail = nextDetail;
    rootEl.classList.toggle("in-detail", appState.detail !== null);
    el("settings-home").hidden = appState.detail !== null;
    el("detail-back").hidden = appState.detail === null;
    el("detail-title").textContent = button?.querySelector("span")?.textContent || "设置";

    const targetId = appState.detail !== null ? "detail-" + appState.detail : "";
    let activePage = null;
    document.querySelectorAll(".detail").forEach((page) => {
      page.classList.remove("is-prewarming", "is-entering", "is-animating");
      if (page.id === targetId) {
        activePage = page;
      } else {
        page.hidden = true;
      }
    });
    if (activePage) {
      if (activePage.id === "detail-0") themeDetailPrewarmed = true;
      const motionOff = rootEl.dataset.motion === "off";
      if (motionOff) {
        activePage.hidden = false;
      } else {
        activePage.classList.add("is-entering");
        activePage.hidden = false;
        void activePage.offsetWidth;
        detailEnterRaf = requestAnimationFrame(() => {
          detailEnterRaf = 0;
          if (appState.detail !== nextDetail || activePage.hidden) return;
          activePage.classList.add("is-animating");
          activePage.classList.remove("is-entering");
          detailEnterTimer = setTimeout(() => {
            detailEnterTimer = 0;
            activePage.classList.remove("is-animating");
          }, 230);
        });
      }
    }
    const restoreY = appState.detail === null ? settingsHomeScroll : 0;
    if (landscapeMedia.matches) el("settings-sheet").scrollTop = restoreY;
    else window.scrollTo(0, restoreY);
    if (task.open) dismissTask();
    if (appState.detail !== "3") {
      getProToolsCtrl()?.closeToolSheet?.();
      getLabCtrl()?.stopLabTools?.(true);
      getProToolsCtrl()?.stopProTools?.(true);
      getProToolsCtrl()?.clearTransitQueryUi?.();
    }
    if (appState.detail === "3") {
      stopWriteAndScanBeforeTools();
      if (!opts.keepAdvTab) {
        getProToolsCtrl()?.switchAdvTab?.("query");
      }
      getProToolsCtrl()?.refreshHceDebugUi?.();
    }

    if (returningFromDrawer && landscapeMedia.matches) {
      setSettingsSheetOpen(false);
    } else if (returningToTab && !landscapeMedia.matches) {
      const savedY = detailReturnScrollY;
      detailReturnScrollY = 0;
      selectTab(returningToTab, false);
      if (savedY > 0) requestAnimationFrame(() => window.scrollTo(0, savedY));
    }
    syncBackInterceptor();
  }
  el("detail-back").onclick = () => openDetail(null);
  document.querySelectorAll("[data-detail]").forEach(btn => btn.onclick = () => openDetail(btn));

  el("write-more-tools")?.addEventListener("click", () => {
    const entry = document.querySelector('#settings-home [data-detail="3"]');
    if (!entry || appState.detail !== null) return;
    detailReturnWasDrawer = landscapeMedia.matches;
    detailReturnTab = detailReturnWasDrawer ? null : "write";
    detailReturnScrollY = window.scrollY;
    if (detailReturnWasDrawer) setSettingsSheetOpen(true);
    else selectTab("settings", false);
    openDetail(entry, { preserveReturn: true, keepAdvTab: true });
    getProToolsCtrl()?.switchAdvTab?.("workshop");
  });

  function triggerRootProbe(silent = false) {
    if (appState.rootProbing || !bridge?.probeRootAsync) return;
    appState.rootProbing = true;
    if (!silent) el("root-state").textContent = "检测中…";
    const btn = el("root-refresh");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "检测中…";
    }
    try {
      bridge.probeRootAsync();
    } catch {
      appState.rootProbing = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = "检测 Root";
      }
    }
  }

  const appearance = setupAppearance({
    onEffectiveChange(mode, isDark, bgHex) {
      try { bridge?.onThemeChanged?.(mode, isDark, bgHex || ""); } catch (err) { logError("app", err); }
    },
    onHaptic() { emitHaptic?.(false); },
    openColorPicker,
    onDefaultCardAppearanceChange,
  });
  const themeButtons = [...document.querySelectorAll(".theme-btn")];

  function applyTheme(mode, persist = true) {
    const valid = mode === "light" || mode === "dark" ? mode : "auto";
    rootEl.setAttribute("data-theme", valid);
    appearance.refresh();
    for (const btn of themeButtons) {
      btn.setAttribute("aria-pressed", String(btn.dataset.themeValue === valid));
    }
    if (persist) {
      try { localStorage.setItem(THEME_KEY, valid); } catch (err) { logError("app", err); }
    }
  }

  let initTheme = "auto";
  try { initTheme = localStorage.getItem(THEME_KEY) || "auto"; } catch (err) { logError("app", err); }
  applyTheme(initTheme, false);

  for (const btn of themeButtons) {
    btn.addEventListener("click", () => applyTheme(btn.dataset.themeValue));
  }
  darkMedia.addEventListener("change", () => {
    if (rootEl.getAttribute("data-theme") === "auto") applyTheme("auto", false);
  });

  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          appState.userSettings = { ...appState.userSettings, ...parsed };
        }
      }
      if (!appState.userSettings.privacyDefaultV2) {
        appState.userSettings.globalHideInfo = true;
        appState.userSettings.privacyDefaultV2 = true;
        saveSettings();
      }
    } catch (err) { logError("settings.loadSettings", err); }
  }

  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(appState.userSettings)); } catch (err) { logError("app", err); }
  }

  const densityButtons = [...document.querySelectorAll(".density-btn")];
  const sortButtons = [...document.querySelectorAll(".sort-btn")];

  function applySettings() {
    const validDensity = ["compact", "normal", "relaxed"].includes(appState.userSettings.density)
      ? appState.userSettings.density : "normal";
    rootEl.setAttribute("data-density", validDensity);
    for (const btn of densityButtons) {
      btn.setAttribute("aria-pressed", String(btn.dataset.density === validDensity));
    }
    const validSort = ["manual", "frequent", "recent"].includes(appState.userSettings.sortMode) ? appState.userSettings.sortMode : "manual";
    for (const btn of sortButtons) {
      btn.setAttribute("aria-pressed", String(btn.dataset.sort === validSort));
    }
    if (typeof bridge?.getHapticPreference === "function") {
      try {
        const pref = bridge.getHapticPreference();
        if (pref === 0 || pref === 1) appState.userSettings.haptic = pref === 1;
      } catch (err) { logError("app", err); }
    }
    syncGlobalPrivacyUi();
    el("setting-auto-read").checked = Boolean(appState.userSettings.autoRead);
    if (el("setting-auto-write")) el("setting-auto-write").checked = Boolean(appState.userSettings.autoWrite);
    el("setting-keep-awake").checked = Boolean(appState.userSettings.keepAwake);
    el("setting-haptic").checked = Boolean(appState.userSettings.haptic);
    if (el("setting-remember-draft")) el("setting-remember-draft").checked = Boolean(appState.userSettings.rememberTemplateDraft);
    el("setting-auto-root").checked = appState.userSettings.autoProbeRoot !== false;
    try { bridge?.setHapticEnabled?.(Boolean(appState.userSettings.haptic)); } catch (err) { logError("app", err); }
    try { bridge?.setKeepScreenOn?.(Boolean(appState.focusCardId && appState.userSettings.keepAwake)); } catch (err) { logError("app", err); }
  }

  for (const btn of densityButtons) {
    btn.addEventListener("click", () => {
      appState.userSettings.density = btn.dataset.density;
      saveSettings();
      applySettings();
    });
  }

  for (const btn of sortButtons) {
    btn.addEventListener("click", () => {
      appState.userSettings.sortMode = btn.dataset.sort;
      saveSettings();
      applySettings();
      renderWallet();
      emitHaptic(false);
    });
  }

  function isGlobalInfoHidden() {
    return Boolean(appState.userSettings.globalHideInfo);
  }

  function syncGlobalPrivacyUi() {
    const hidden = isGlobalInfoHidden();
    const revealed = !hidden;
    rootEl.classList.toggle("is-privacy-hidden", hidden);
    for (const btnId of ["wallet-privacy-btn", "focus-privacy-btn"]) {
      const btn = el(btnId);
      if (!btn) continue;
      btn.setAttribute("aria-pressed", String(revealed));
      btn.setAttribute("aria-label", hidden ? "显示所有卡片信息" : "隐藏所有卡片信息");
      btn.classList.toggle("is-active", revealed);
      const onIco = btn.querySelector(".eye-icon-on");
      const offIco = btn.querySelector(".eye-icon-off");
      if (onIco) onIco.toggleAttribute("hidden", hidden);
      if (offIco) offIco.toggleAttribute("hidden", !hidden);
    }
  }

  function popButtonIcon(btn) {
    if (!btn) return;
    btn.classList.remove("is-popping");
    void btn.offsetWidth;
    btn.classList.add("is-popping");
    setTimeout(() => btn.classList.remove("is-popping"), 220);
  }

  function toggleGlobalPrivacy(triggerBtn = null) {
    appState.userSettings.globalHideInfo = !Boolean(appState.userSettings.globalHideInfo);
    saveSettings();
    syncGlobalPrivacyUi();
    popButtonIcon(triggerBtn || el("wallet-privacy-btn"));
    triggerBtn?.blur?.();
    emitHaptic(false);
    // Zero DOM rebuild on wallet & fullscreen — pure CSS transitions opacity smoothly at 120fps!
    renderWriteSources();
  }

  el("wallet-privacy-btn")?.addEventListener("click", (e) => toggleGlobalPrivacy(e.currentTarget));
  el("focus-privacy-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleGlobalPrivacy(e.currentTarget);
  });

  el("setting-auto-read").addEventListener("change", (e) => {
    appState.userSettings.autoRead = e.target.checked;
    saveSettings();
  });

  el("setting-auto-write")?.addEventListener("change", (e) => {
    appState.userSettings.autoWrite = e.target.checked;
    saveSettings();
  });

  el("setting-keep-awake").addEventListener("change", (e) => {
    appState.userSettings.keepAwake = e.target.checked;
    saveSettings();
    try { bridge?.setKeepScreenOn?.(Boolean(appState.focusCardId && appState.userSettings.keepAwake)); } catch (err) { logError("app", err); }
  });

  el("setting-remember-draft")?.addEventListener("change", (e) => {
    appState.userSettings.rememberTemplateDraft = e.target.checked;
    saveSettings();
    showToast(e.target.checked ? "已开启记住模板上次填写内容" : "保存后将自动清空模板表单");
  });
  el("setting-haptic").addEventListener("change", (e) => {
    appState.userSettings.haptic = e.target.checked;
    saveSettings();
    try { bridge?.setHapticEnabled?.(appState.userSettings.haptic); } catch (err) { logError("app", err); }
  });

  el("setting-auto-root").addEventListener("change", (e) => {
    appState.userSettings.autoProbeRoot = e.target.checked;
    saveSettings();
    if (appState.userSettings.autoProbeRoot && !appState.rootProbedOnce) triggerRootProbe(false);
  });

  el("setting-open-nfc").addEventListener("click", () => bridge?.openNfcSettings());

  function setSettingsSheetOpen(open) {
    appState.settingsSheetOpen = Boolean(open);
    el("settings-backdrop").classList.toggle("is-open", appState.settingsSheetOpen);
    el("settings-backdrop").setAttribute("aria-hidden", String(!appState.settingsSheetOpen));
    el("settings-sheet").classList.toggle("is-open", appState.settingsSheetOpen);
    el("settings-sheet").setAttribute("aria-hidden", String(!appState.settingsSheetOpen));
    el("settings-pill").setAttribute("aria-expanded", String(appState.settingsSheetOpen));
    if (!open && appState.detail !== null) openDetail(null, { skipReturn: true });
    if (appState.settingsSheetOpen) {
      setTimeout(() => prewarmThemeDetailOnce(), 90);
    }
    syncBackInterceptor();
  }

  el("settings-pill").addEventListener("click", () => setSettingsSheetOpen(!appState.settingsSheetOpen));
  el("settings-backdrop").addEventListener("click", () => setSettingsSheetOpen(false));
  el("settings-close").addEventListener("click", () => setSettingsSheetOpen(false));

  function setRootStatus(msg, error = false) {
    const node = el("root-status");
    node.textContent = msg;
    node.dataset.error = String(error);
  }

  el("root-refresh").addEventListener("click", () => {
    triggerRootProbe(false);
  });

  el("conf-select").addEventListener("change", (e) => {
    bridge?.setPreferredConfigPath(e.target.value);
  });

  el("sync-sak").addEventListener("change", (e) => {
    bridge?.setSyncSak(e.target.checked);
  });

  el("restore-uid").addEventListener("click", () => {
    if (!hwState.nfcEnabled && !appState.transition) return showToast("请先开启系统 NFC", true);
    confirmTask("还原系统 UID", "此操作会重启系统 NFC。", "继续", () => {
      appState.inlineCardId = "";
      setDesiredEmulation("off");
      if (!appState.transition) changeUid(null);
      else reconcileEmulation();
    });
  });

  el("copy-root-log").addEventListener("click", () => {
    bridge?.copyText(el("root-log").textContent || "");
    setRootStatus("已复制执行日志", false);
  });

  el("nfc-chip").onclick = () => bridge?.openNfcSettings();
  el("open-nfc-settings").addEventListener("click", () => bridge?.openNfcSettings());

  const vaultBody = el("vault-body");
  let onDismiss = null;
  let busy = false;
  function node(tag,text,cls) {
    const n = document.createElement(tag);
    if (text !== undefined) n.textContent=text;
    if (cls) n.className=cls;
    return n;
  }
  function action(text,callback,cls="btn-soft") {
    const b=node("button",text,cls);
    b.type="button";
    b.onclick=callback;
    return b;
  }
  function closePanel() {
    if (busy) return;
    const cancel=onDismiss;
    onDismiss=null;
    panel.close();
    vaultBody.replaceChildren();
    cancel?.();
    syncBackInterceptor();
  }
  panel.oncancel=e=>{ e.preventDefault(); closePanel(); };
  el("vault-close").onclick=closePanel;
  bindDialogBackdropClose(panel, closePanel, () => !busy);
  function sheet(title, cancel=null) {
    panel.classList.remove("is-facts");
    onDismiss=cancel;
    el("vault-title").textContent=title;
    vaultBody.replaceChildren();
    if (!panel.open) panel.showModal();
    panel.scrollTop=0;
    syncBackInterceptor();
  }
  const dateLabel=t=>t ? new Date(t).toLocaleString("zh-CN",{hour12:false}) : "未记录";
  function row(key,value) {
    const r=node("div",undefined,"fact-row");
    r.append(node("span",key),node("b",value));
    return r;
  }
  function showFacts(c,back) {
    if (!c) return;
    sheet("卡片详情");
    panel.classList.add("is-facts");
    const facts=node("div",undefined,"fact-list");
    facts.append(
      row("名称", c.name),
      row("类型", kindLabel(c.kind)),
      row("卡号", isGlobalInfoHidden() ? "已隐藏" : (c.uid || "未记录")),
      ...(c.atqa || c.sak || c.ats ? [row("射频参数", [c.atqa ? `ATQA ${c.atqa}` : "", c.sak ? `SAK ${c.sak}` : "", c.ats ? `ATS ${c.ats}` : ""].filter(Boolean).join(" · "))] : []),
      row("使用统计", `已触发 ${Number(c.useCount) || 0} 次${c.lastUsedAt ? ` · 最近 ${new Date(c.lastUsedAt).toLocaleString("zh-CN", { hour12: false })}` : ""}`),
      ...(c.kind !== "uid" && c.summary ? [row("内容", isGlobalInfoHidden() ? "已隐藏" : c.summary)] : []),
      row("技术类型", c.techs || "未记录"),
      ...(c.atqa || c.sak || c.ats ? [] : [row("SAK / ATQA", "— · —")]),
      row("NDEF 内容", c.ndefBase64 ? `${base64ByteLength(c.ndefBase64)} B · 可写入` : "无")
    );
    if (c.maxSize) facts.append(row("标签容量", `${c.maxSize} B · ${c.writable ? "可写" : "只读"}`));
    facts.append(row("保存时间", dateLabel(c.createdAt)));
    if (c.updatedAt) facts.append(row("最后修改", dateLabel(c.updatedAt)));
    vaultBody.append(facts);
    if (c.kind !== "auto") vaultBody.append(action("二维码分享", () => showShareQr(c, () => showFacts(c, back)), "btn-primary"));
    if (back) vaultBody.append(action("返回重复检测",back));
  }
  el("focus-info").onclick=()=>showFacts(appState.cards.find(c=>c.id===appState.focusCardId));
  el("edit-info").onclick=()=>showFacts(appState.cards.find(c=>c.id===appState.editingCardId));

  function updateBlockReason(old) {
    if (old.kind === "auto") return "组合任务包含本机步骤，请另存为新卡片。";
    if ([hwState.activeRootCardId, hwState.activeHceId, appState.desiredEmulation?.cardId,
      appState.transition?.targetCardId].includes(old.id)) return "请先停止模拟再更新。";
    return "";
  }

  function saveCandidate(card, opts = {}) {
    const reportFailure = opts.onSaveError || ((msg) => setFormStatus(msg, true));
    const normalize=v=>(v||"").replace(/[: -]/g,"").toUpperCase();
    const uid=normalize(card.uid);
    const matches=appState.cards.filter(c=>uid ? normalize(c.uid)===uid :
      !c.uid && card.ndefBase64 && c.ndefBase64===card.ndefBase64);
    function storeCandidate(old) {
      if (old) {
        const current = appState.cards.find(c => c.id === old.id);
        const reason = !current || current.kind !== old.kind || current.uid !== old.uid ||
          current.ndefBase64 !== old.ndefBase64 || current.updatedAt !== old.updatedAt
          ? "卡片已变化，请重新核对后再更新。" : updateBlockReason(current);
        if (reason) {
          if (panel.open) closePanel();
          return reportFailure(reason);
        }
        old = current;
      }
      const encCheck = validateCardEncoding(card);
      if (!encCheck.ok) {
        if (panel.open) closePanel();
        return reportFailure(encCheck.error);
      }
      const oldId = old?.id || "";
      const oldBg = old?.bgImage || "";
      const next = old
        ? {
            ...reconcileDuplicateCard(old, card),
            id: old.id,
            createdAt: old.createdAt,
            updatedAt: Date.now(),
            theme: old.theme,
            group: card.group || old.group || "",
            pattern: normalizeCardPattern(old.pattern),
            patternText: old.patternText || "",
            hideInfo: old.hideInfo || card.hideInfo,
            bgImage: card.bgImage || old.bgImage,
            bgStyle: card.bgImage ? (card.bgStyle || null) : (old.bgStyle || null),
          }
        : {
            ...card,
            theme: card.theme || getDefaultCardTheme(appState.cards),
            pattern: card.pattern ? normalizeCardPattern(card.pattern) : getDefaultCardPattern(),
          };
      const candidateImagesToClean = oldBg && oldBg !== next.bgImage ? [oldBg] : [];
      const ok = commitCards(
        (draft) => (
          oldId
            ? draft.map((c) => (c.id === oldId
                ? {
                    ...next,
                    id: c.id,
                    createdAt: c.createdAt,
                    group: next.group || c.group || "",
                    pinned: Boolean(c.pinned),
                    useCount: Number(c.useCount) || 0,
                    lastUsedAt: Number(c.lastUsedAt) || 0,
                  }
                : c))
            : [...draft, next]
        ),
        {
          candidateImagesToClean,
          errorMsg: "卡包保存失败，请检查可用空间",
        }
      );
      if (!ok) {
        if (panel.open) closePanel();
        return reportFailure(
          appState.cardsReadOnly ? "卡库数据读取异常，已进入只读保护并停止写入" : "卡包保存失败，请检查可用空间"
        );
      }
      if (panel.open) closePanel();
      renderWallet();
      renderWriteSources();
      opts?.onSaved?.(next);
      if (!opts.preserveReadForm && (!opts.keepDraftIfRemember || !appState.userSettings.rememberTemplateDraft)) {
        clearCreateForm(false, false);
      }
      selectTab("cards");
      showToast(old ? "已更新卡片" : "已保存到卡包");
    }
    if (!matches.length) return storeCandidate();
    let index=0;
    function review() {
      const old=matches[index];
      const identical=(old.ndefBase64||"")===(card.ndefBase64||"");
      sheet(uid?"发现相同卡号":"发现相同内容");
      if (matches.length>1) {
        const choose=node("select");
        choose.setAttribute("aria-label","选择要核对的卡片");
        matches.forEach((m,i)=>choose.add(new Option((i+1)+" · "+m.name,String(i))));
        choose.selectedIndex=index;
        choose.onchange=()=>{index=choose.selectedIndex;review();};
        vaultBody.append(choose);
      }
      const text=!identical ? "NDEF 内容不同，更新会替换原内容。" :
        card.ndefBase64 ? "两张卡的 NDEF 内容相同。" : "两张卡均只记录了卡号。";
      const reason = updateBlockReason(old);
      const update=action("更新已有卡片",()=>storeCandidate(old),identical?"btn-primary":"btn-soft");
      update.disabled=Boolean(reason);
      vaultBody.append(row("已有卡片",old.name),row("新名称",card.name),
        node("p",text+" "+(reason || "更新保留原排序和卡色。"),"micro-note"),
        action("查看已有卡片",()=>showFacts(old,review),"vault-text"),
        action("另存为新卡片",()=>storeCandidate(null),identical?"btn-soft":"btn-primary"),update);
    }
    review();
  }

  function waitArchive(message) {
    sheet(message);
    busy=true;
    el("vault-close").disabled=true;
    vaultBody.append(node("p","请在系统文件选择器中选择位置，处理期间请保持应用打开。","micro-note"));
  }
  function archiveResult(info) {
    busy=false;
    el("vault-close").disabled=false;
    onDismiss=null;
    const status=el("archive-status");
    if (info.add!==undefined) {
      sheet("恢复预览",()=>bridge.finishArchive(false));
      vaultBody.append(row("将新增",info.add+" 张"),row("已存在，跳过",info.skip+" 张"),
        node("p","按原顺序追加，不覆盖现有卡片。相同 ID 或名称、卡号和内容均一致时跳过。","micro-note"));
      if (info.add) {
        vaultBody.append(node("p",info.names.join("、")+(info.add>4?"…":""),"micro-note"),
          action("确认合并",()=>{waitArchive("正在恢复");bridge.finishArchive(true);},"btn-primary"));
      }
      vaultBody.append(action(info.add?"取消":"完成",closePanel));
      return;
    }
    closePanel();
    if (info.merged!==undefined) { loadCards();renderWallet();renderWriteSources(); }
    const skipBgNote = info.skippedImages > 0 ? `（跳过 ${info.skippedImages} 张缺失背景图）` : "";
    status.textContent=info.error || (info.cancel?"已取消":info.exported!==undefined?
      "已加密备份 "+info.exported+" 张卡片"+skipBgNote:"已恢复 "+info.merged+" 张卡片");
    if (!info.cancel) showToast(status.textContent,!!info.error);
  }
  function askPassword(exporting) {
    if (exporting && !appState.cards.length) {
      const st = el("archive-status");
      if (st) st.textContent = "卡包为空，暂无可备份的卡片";
      return showToast("卡包为空，暂无可备份的卡片");
    }
    if (hwState.writeMode || appState.transition) {
      const st = el("archive-status");
      if (st) st.textContent = "请先结束当前读写操作后再试";
      return showToast("请先结束当前操作");
    }
    sheet(exporting?"加密备份":"从文件恢复");
    const form=node("form");
    const pass=node("input"),repeat=node("input"),err=node("p","","micro-note");
    for (const input of [pass,repeat]) {
      input.type="password";input.maxLength=128;input.required=true;
      input.autocomplete="off";
      input.placeholder=input===pass?"备份密码":"再次输入密码";
      input.setAttribute("aria-label",input.placeholder);
    }
    form.append(node("p",exporting?"设置至少 8 位密码，遗忘后无法找回。":"输入导出时设置的密码，然后选择 .nfcv 文件。","micro-note"),pass);
    if (exporting) form.append(repeat);
    const submit=node("button",exporting?"选择保存位置":"选择备份文件","btn-primary");
    submit.type="submit";
    form.append(err,submit);
    form.onsubmit=e=>{
      e.preventDefault();
      if (pass.value.length<8) {err.textContent="密码至少需要 8 位";return;}
      if (exporting && pass.value!==repeat.value) {err.textContent="两次密码不一致";return;}
      const secret=pass.value;
      form.reset();
      waitArchive("正在处理备份");
      try {bridge.openArchive(exporting,secret);}
      catch {archiveResult({error:"无法打开文件选择器"});}
    };
    vaultBody.append(form);
  }
  el("export-vault").onclick=()=>askPassword(true);
  el("import-vault").onclick=()=>askPassword(false);

  el("copy-env-diag")?.addEventListener("click", () => {
    const report = [
      `NFCVault 环境诊断`,
      `设备: ${el("dev-model")?.textContent || hwState.deviceModel || "未知"}`,
      `系统 NFC: ${hwState.nfcSupported ? (hwState.nfcEnabled ? "已开启" : "未开启") : "不支持"}`,
      `纯被读模式: ${hwState.listenOnly ? "活跃" : "待机"}`,
      `Root 状态: ${el("root-state")?.textContent || "未检测"}`,
      `NFC 配置文件: ${el("conf-select")?.value || "无"}`,
      `当前静态 UID: ${el("root-active-uid")?.textContent || "系统默认"}`,
      `卡包数量: ${appState.cards.length} 张`,
    ].join("\n");
    bridge?.copyText(report);
    showToast("已复制 NFC 环境诊断报告");
  });

  const DISCLAIMER_VERSION = "v1";
  const DISCLAIMER_KEY = "nfcvault-disclaimer-version";
  const GITHUB_REPO_URL = "https://github.com/qianci742624/NFCVault-Android";

  function switchLegalTab(tab = "disclaimer") {
    const isPrivacy = tab === "privacy";
    const discPane = el("legal-pane-disclaimer");
    const privPane = el("legal-pane-privacy");
    if (discPane) { discPane.hidden = isPrivacy; discPane.scrollTop = 0; }
    if (privPane) { privPane.hidden = !isPrivacy; privPane.scrollTop = 0; }
    const titleEl = el("disclaimer-title");
    if (titleEl) {
      titleEl.textContent = appState.disclaimerMandatory
        ? "免责协议与隐私政策"
        : (isPrivacy ? "隐私政策" : "免责协议");
    }
    const seg = el("legal-seg");
    if (seg) {
      for (const b of seg.querySelectorAll("button[data-legal-tab]")) {
        const active = b.dataset.legalTab === (isPrivacy ? "privacy" : "disclaimer");
        b.classList.toggle("is-active", active);
        b.setAttribute("aria-pressed", String(active));
      }
    }
  }

  function openDisclaimerModal(mandatory, initialTab = "disclaimer") {
    appState.disclaimerMandatory = Boolean(mandatory);
    appState.disclaimerOpen = true;
    switchLegalTab(initialTab);
    el("disclaimer-actions-mandatory").hidden = !appState.disclaimerMandatory;
    el("disclaimer-actions-review").hidden = appState.disclaimerMandatory;
    el("disclaimer-backdrop").classList.add("is-open");
    el("disclaimer-backdrop").setAttribute("aria-hidden", "false");
    el("disclaimer-modal").classList.add("is-open");
    el("disclaimer-modal").setAttribute("aria-hidden", "false");
    syncBackInterceptor();
  }

  function closeDisclaimerModal() {
    if (appState.disclaimerMandatory) return;
    appState.disclaimerOpen = false;
    el("disclaimer-backdrop").classList.remove("is-open");
    el("disclaimer-backdrop").setAttribute("aria-hidden", "true");
    el("disclaimer-modal").classList.remove("is-open");
    el("disclaimer-modal").setAttribute("aria-hidden", "true");
    syncBackInterceptor();
  }

  function checkFirstLaunchDisclaimer() {
    let accepted = "";
    try {
      accepted = bridge?.getAcceptedDisclaimerVersion?.() || localStorage.getItem(DISCLAIMER_KEY) || "";
    } catch (err) {
      console.warn("[NFCVault:disclaimer.check]", err);
    }
    if (accepted !== DISCLAIMER_VERSION) {
      openDisclaimerModal(true, "disclaimer");
    }
  }

  (() => {
    const ghBtn = el("about-github");
    if (ghBtn) {
      ghBtn.addEventListener("click", () => {
        const opened = bridge?.openExternalUrl?.(GITHUB_REPO_URL);
        if (opened === false) {
          bridge?.copyText?.(GITHUB_REPO_URL);
          showToast("已复制 GitHub 仓库地址", false);
        } else if (opened === undefined) {
          window.open(GITHUB_REPO_URL, "_blank", "noopener");
        }
      });
    }

    el("about-disclaimer")?.addEventListener("click", () => openDisclaimerModal(false, "disclaimer"));
    el("about-privacy")?.addEventListener("click", () => openDisclaimerModal(false, "privacy"));
    el("legal-seg")?.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-legal-tab]");
      if (!btn) return;
      emitHaptic(false);
      switchLegalTab(btn.dataset.legalTab);
    });

    el("disclaimer-accept")?.addEventListener("click", () => {
      try { bridge?.acceptDisclaimer?.(DISCLAIMER_VERSION); } catch (err) { console.warn("[NFCVault:disclaimer.bridge]", err); }
      try { localStorage.setItem(DISCLAIMER_KEY, DISCLAIMER_VERSION); } catch (err) { console.warn("[NFCVault:disclaimer.storage]", err); }
      appState.disclaimerMandatory = false;
      closeDisclaimerModal();
      emitHaptic(false);
    });

    el("disclaimer-decline")?.addEventListener("click", () => {
      if (bridge?.exitApp) {
        bridge.exitApp();
      } else {
        showToast("不同意免责协议无法使用本应用", true);
      }
    });

    el("disclaimer-close")?.addEventListener("click", closeDisclaimerModal);
    el("disclaimer-backdrop")?.addEventListener("click", () => {
      if (!appState.disclaimerMandatory) closeDisclaimerModal();
    });

    const verEl = el("about-version");
    if (verEl && bridge?.getAppVersion) {
      try {
        const v = String(bridge.getAppVersion() || "").trim();
        if (v) verEl.textContent = v.startsWith("v") ? v : "v" + v;
      } catch (err) { console.warn("[NFCVault:about.version]", err); }
    }

  })();

  return {
    appearance,
    applyTheme,
    prewarmThemeDetailOnce,
    openDetail,
    setSettingsSheetOpen,
    setRootStatus,
    triggerRootProbe,
    loadSettings,
    saveSettings,
    applySettings,
    isGlobalInfoHidden,
    syncGlobalPrivacyUi,
    popButtonIcon,
    toggleGlobalPrivacy,
    vaultBody,
    node,
    action,
    dateLabel,
    closePanel,
    sheet,
    row,
    showFacts,
    saveCandidate,
    waitArchive,
    archiveResult,
    askPassword,
    switchLegalTab,
    openDisclaimerModal,
    closeDisclaimerModal,
    checkFirstLaunchDisclaimer,
  };
}
