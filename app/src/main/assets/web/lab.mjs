/**
 * lab.mjs — 设置 → 进阶功能 (#detail-5)：
 * 贴纸体检、一碰克隆 (NDEF)、永久只读锁定、手机变身电子名片 / 访客 Wi-Fi、快捷模板。
 */

import { bridge, hwState } from "./nfc.mjs";
import { logError } from "./storage.mjs";

const LAB_TEMPLATES = {
  netease: { name: "网易云歌单", placeholder: "粘贴网易云音乐歌单/单曲链接", color: "#d13b47" },
  qqmusic: { name: "QQ 音乐歌单", placeholder: "粘贴 QQ 音乐歌单/单曲链接", color: "#07c160" },
  apple: { name: "Apple Music", placeholder: "粘贴 Apple Music 专辑/歌单链接", color: "#fa2d48" },
  spotify: { name: "Spotify 歌单", placeholder: "粘贴 Spotify 专辑/歌单链接", color: "#1db954" },
  bilibili: { name: "B 站视频/合集", placeholder: "粘贴 B 站视频或收藏夹链接", color: "#fb7299" },
  home: { name: "个人主页", placeholder: "粘贴你的个人主页 / 社交链接", color: "#1677ff" },
};

export function createLabController(ctx) {
  const { el, rootEl, showToast, confirmTask, commitCards, renderWallet, renderWriteSources, openDetail, selectWriteWithCard, lookupStickerAsset, closeToolSheet } = ctx;

  let labMode = null; // null | "inspect" | "clone-read" | "clone-write" | "lock"
  let labCloneBytes = "";
  let labCloneSummary = "";
  let labCloneCount = 0;
  let labHceKind = "vcard";
  let labHceActive = false;
  let labTplKey = "netease";

  function setLabStatus(id, text, state = "") {
    const node = el(id);
    if (!node) return;
    node.hidden = !text;
    node.textContent = text || "";
    node.classList.toggle("is-error", state === "error");
    node.classList.toggle("is-ok", state === "ok");
  }

  function syncLabButtons() {
    const inspBtn = el("lab-inspect-btn");
    if (inspBtn) {
      inspBtn.textContent = labMode === "inspect" ? "停止体检" : "开始体检";
      inspBtn.classList.toggle("is-scanning", labMode === "inspect");
    }
    const crBtn = el("lab-clone-read");
    if (crBtn) crBtn.textContent = labMode === "clone-read" ? "取消读取" : "1. 读取源贴纸";
    const cwBtn = el("lab-clone-write");
    if (cwBtn) {
      cwBtn.disabled = !labCloneBytes && labMode !== "clone-write";
      cwBtn.textContent = labMode === "clone-write" ? "停止克隆" : "2. 写入目标贴纸";
    }
    const lkBtn = el("lab-lock-btn");
    if (lkBtn) lkBtn.textContent = labMode === "lock" ? "取消锁定" : "锁定贴纸";
  }

  function stopLabTools(silent = false) {
    const prev = labMode;
    labMode = null;
    if (prev === "inspect" || prev === "clone-read") {
      try {
        bridge?.setScanMode?.(false);
      } catch (err) {
        logError("lab.stopScan", err);
      }
    } else if (prev === "clone-write" || prev === "lock") {
      try {
        bridge?.stopWriteMode?.();
      } catch (err) {
        logError("lab.stopWrite", err);
      }
    }
    if (labHceActive) {
      labHceActive = false;
      try {
        bridge?.stopHceEmulation?.();
      } catch (err) {
        logError("lab.stopHce", err);
      }
      const hceBtn = el("lab-hce-start");
      if (hceBtn) hceBtn.textContent = "开启 HCE 模拟";
    }
    syncLabButtons();
    if (!silent && prev) showToast("已退出当前贴纸工具", false);
  }

  function handleLabTagScanned(info) {
    if (labMode !== "inspect" && labMode !== "clone-read") return false;
    try {
      bridge?.setScanMode?.(false);
    } catch (err) {
      logError("lab.scanDone", err);
    }

    if (labMode === "inspect") {
      labMode = null;
      syncLabButtons();
      const panelEl = el("lab-inspect-result");
      if (panelEl) panelEl.hidden = false;
      el("insp-chip").textContent = info.chipModel || "通用 NFC 标签";
      el("insp-uid").textContent = info.uid || "—";
      el("insp-atqa").textContent = [info.atqa || "—", info.sak || "—"].join(" / ");
      el("insp-type").textContent = info.ndefType || info.techs || "—";
      const recNum = info.recordCount ?? (info.hasNdef ? 1 : 0);
      const cntTxt = typeof info.nfcCounter === "number" && info.nfcCounter >= 0 ? ` · 已扫 ${info.nfcCounter} 次` : "";
      el("insp-records").textContent = `${recNum} 条${cntTxt}`;
      el("insp-summary").textContent = info.summary || "空白或无 NDEF 内容";

      const badges = el("insp-badges");
      badges.innerHTML = "";
      const addBadge = (txt, warn = false) => {
        const s = document.createElement("span");
        s.className = "lab-badge" + (warn ? " is-warn" : "");
        s.textContent = txt;
        badges.appendChild(s);
      };
      if (info.maxSize > 0) {
        addBadge(info.writable ? "可写入" : "已只读锁死", !info.writable);
        if (info.writable && info.canMakeReadOnly) addBadge("支持锁定");
      } else {
        addBadge("非 NDEF / 未格式化", true);
      }
      if (typeof lookupStickerAsset === "function" && info.uid) {
        const asset = lookupStickerAsset(info.uid);
        if (asset) {
          addBadge(asset.outOfSync ? `关联「${asset.card?.name || asset.cardName}」· 待同步` : `已关联「${asset.card?.name || asset.cardName}」`, asset.outOfSync);
        }
      }
      const used = Number(info.ndefSize) || 0;
      const max = Number(info.maxSize) || 0;
      const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
      el("insp-cap-wrap").hidden = max <= 0;
      el("insp-cap-text").textContent = max > 0 ? `${used} / ${max} B (${pct}%)` : "—";
      el("insp-cap-fill").style.width = `${pct}%`;
      setLabStatus("lab-inspect-status", "");
      return true;
    }

    if (labMode === "clone-read") {
      labMode = null;
      if (!info.hasNdef || !info.ndefBase64) {
        labCloneBytes = "";
        labCloneSummary = "";
        syncLabButtons();
        setLabStatus("lab-clone-status", "源贴纸没有可复制的 NDEF 内容（门禁 UID 无法克隆）", "error");
        return true;
      }
      labCloneBytes = info.ndefBase64;
      labCloneSummary = info.summary || "NDEF 数据";
      labCloneCount = 0;
      syncLabButtons();
      setLabStatus(
        "lab-clone-status",
        `已读取源贴纸（${info.ndefSize || 0} B · ${labCloneSummary}），请点「2. 写入目标贴纸」`,
        "ok"
      );
      return true;
    }
    return false;
  }

  function handleLabTagWritten(res) {
    if (labMode !== "clone-write" && labMode !== "lock") return false;
    const ok = Boolean(res?.ok);
    const msg = res?.message || (ok ? "操作成功" : "操作失败");

    if (labMode === "clone-write") {
      if (ok) {
        labCloneCount += 1;
        setLabStatus("lab-clone-status", `已连续克隆 ${labCloneCount} 张 · ${msg}（可继续贴下一张）`, "ok");
      } else {
        labMode = null;
        syncLabButtons();
        setLabStatus("lab-clone-status", msg, "error");
      }
      return true;
    }

    if (labMode === "lock") {
      labMode = null;
      syncLabButtons();
      setLabStatus("lab-lock-status", msg, ok ? "ok" : "error");
      return true;
    }
    return false;
  }

  function buildLabHcePayload() {
    if (labHceKind === "vcard") {
      const name = el("lab-vc-name").value.trim();
      const phone = el("lab-vc-phone").value.trim();
      const email = el("lab-vc-email").value.trim();
      const url = el("lab-vc-url").value.trim();
      if (!name && !phone && !email && !url) {
        showToast("请至少填写一项名片信息", true);
        return null;
      }
      const b64 = bridge?.encodeVcard?.(name, phone, email, url) || "";
      if (!b64) {
        showToast("电子名片编码失败", true);
        return null;
      }
      return {
        kind: "text",
        name: name ? `名片 · ${name}` : "电子名片",
        payloadText: [name, phone, email, url].filter(Boolean).join(" / "),
        ndefBase64: b64,
      };
    }
    const ssid = el("lab-wf-ssid").value.trim();
    const pass = el("lab-wf-pass").value;
    if (!ssid) {
      showToast("请填写 Wi-Fi 名称", true);
      return null;
    }
    const b64 = bridge?.encodeNdef?.("wifi", ssid, pass) || "";
    if (!b64) {
      showToast("Wi-Fi 配置编码失败", true);
      return null;
    }
    return {
      kind: "wifi",
      name: `Wi-Fi · ${ssid}`,
      payloadText: ssid,
      wifiPass: pass,
      ndefBase64: b64,
    };
  }

  function buildLabTemplateCard() {
    const tpl = LAB_TEMPLATES[labTplKey] || LAB_TEMPLATES.home;
    const rawUrl = el("lab-tpl-url").value.trim();
    if (!rawUrl) {
      showToast("请先粘贴分享链接", true);
      return null;
    }
    const name = el("lab-tpl-name").value.trim() || tpl.name;
    const b64 = bridge?.encodeNdef?.("url", rawUrl, "") || "";
    if (!b64) {
      showToast("链接编码失败", true);
      return null;
    }
    return {
      id: "card_" + Date.now(),
      name,
      kind: "url",
      theme: tpl.color,
      pattern: rootEl.dataset.defaultCardPattern || "chevron",
      payloadText: rawUrl,
      ndefBase64: b64,
      uid: "",
      sak: "",
      hideInfo: false,
      createdAt: Date.now(),
    };
  }

  // Bind UI events
  el("lab-inspect-btn")?.addEventListener("click", () => {
    if (labMode === "inspect") {
      stopLabTools(true);
      setLabStatus("lab-inspect-status", "");
      return;
    }
    if (!hwState.nfcEnabled) return showToast("请先开启系统 NFC", true);
    stopLabTools(true);
    labMode = "inspect";
    syncLabButtons();
    setLabStatus("lab-inspect-status", "请将 NFC 贴纸贴近手机背面…", "ok");
    try {
      bridge?.setScanMode?.(true);
    } catch (err) {
      logError("lab.startInspect", err);
      showToast("无法启动读取模式", true);
    }
  });

  el("lab-clone-read")?.addEventListener("click", () => {
    if (labMode === "clone-read") {
      stopLabTools(true);
      setLabStatus("lab-clone-status", "已取消读取");
      return;
    }
    if (!hwState.nfcEnabled) return showToast("请先开启系统 NFC", true);
    stopLabTools(true);
    labMode = "clone-read";
    syncLabButtons();
    setLabStatus("lab-clone-status", "请将「源贴纸」贴近手机背面…", "ok");
    try {
      bridge?.setScanMode?.(true);
    } catch (err) {
      logError("lab.startCloneRead", err);
      showToast("无法启动读取模式", true);
    }
  });

  el("lab-clone-write")?.addEventListener("click", () => {
    if (labMode === "clone-write") {
      stopLabTools(true);
      setLabStatus("lab-clone-status", labCloneCount > 0 ? `克隆已结束，共完成 ${labCloneCount} 张` : "已停止克隆");
      return;
    }
    if (!labCloneBytes) return showToast("请先读取源贴纸", true);
    if (!hwState.nfcEnabled) return showToast("请先开启系统 NFC", true);
    stopLabTools(true);
    const ok = bridge?.startWriteMode?.(labCloneBytes, "batch");
    if (!ok) return showToast("无法启动写入模式", true);
    labMode = "clone-write";
    syncLabButtons();
    setLabStatus("lab-clone-status", "请将空白/可写「目标贴纸」贴近手机背面（支持连续克隆）…", "ok");
  });

  el("lab-lock-btn")?.addEventListener("click", () => {
    if (labMode === "lock") {
      stopLabTools(true);
      setLabStatus("lab-lock-status", "");
      return;
    }
    if (!hwState.nfcEnabled) return showToast("请先开启系统 NFC", true);
    confirmTask(
      "确认永久只读锁定？",
      "此操作物理不可逆！锁死后该贴纸将永久变为只读，任何工具都无法再次修改或清空。请确认当前贴纸内容已无误。",
      "确认进入锁定",
      () => {
        stopLabTools(true);
        const emptyB64 = bridge?.encodeNdef?.("empty", "", "") || "";
        if (!emptyB64) return showToast("初始化锁定指令失败", true);
        const ok = bridge?.startWriteMode?.(emptyB64, "lock");
        if (!ok) return showToast("无法启动锁定模式", true);
        labMode = "lock";
        syncLabButtons();
        setLabStatus("lab-lock-status", "已就绪：请将要永久锁死的贴纸贴近手机背面…", "error");
      },
      true
    );
  });

  el("lab-hce-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-lab-hce]");
    if (!btn) return;
    labHceKind = btn.dataset.labHce;
    for (const b of el("lab-hce-seg").querySelectorAll("button[data-lab-hce]")) {
      const active = b.dataset.labHce === labHceKind;
      b.classList.toggle("is-active", active);
      b.setAttribute("aria-pressed", String(active));
    }
    el("lab-vcard-fields").hidden = labHceKind !== "vcard";
    el("lab-wifi-fields").hidden = labHceKind !== "wifi";
  });

  el("lab-hce-start")?.addEventListener("click", () => {
    if (labHceActive) {
      labHceActive = false;
      try {
        bridge?.stopHceEmulation?.();
      } catch (err) {
        logError("lab.stopHceBtn", err);
      }
      el("lab-hce-start").textContent = "开启 HCE 模拟";
      setLabStatus("lab-hce-status", "已停止模拟");
      return;
    }
    if (!hwState.nfcEnabled) return showToast("请先开启系统 NFC", true);
    const built = buildLabHcePayload();
    if (!built) return;
    stopLabTools(true);
    const ok = bridge?.activateHceCard?.("__lab_hce__", built.name || "NFC 贴纸", built.ndefBase64);
    if (!ok) return showToast("无法启动 HCE 模拟", true);
    labHceActive = true;
    el("lab-hce-start").textContent = "停止模拟";
    setLabStatus("lab-hce-status", `正在模拟「${built.name}」，请让对方手机背面贴近本机…`, "ok");
  });

  el("lab-hce-save")?.addEventListener("click", () => {
    const built = buildLabHcePayload();
    if (!built) return;
    const newCard = {
      id: "card_" + Date.now(),
      name: built.name,
      kind: built.kind,
      theme: labHceKind === "vcard" ? "#1677ff" : "#2d6a4f",
      pattern: rootEl.dataset.defaultCardPattern || "chevron",
      payloadText: built.payloadText,
      wifiPass: built.wifiPass || "",
      ndefBase64: built.ndefBase64,
      uid: "",
      sak: "",
      hideInfo: false,
      createdAt: Date.now(),
    };
    const saved = commitCards((draft) => {
      draft.unshift(newCard);
      return draft;
    });
    if (!saved) return;
    renderWallet();
    renderWriteSources();
    closeToolSheet?.();
    showToast(`已将「${newCard.name}」保存到卡包`, false);
  });

  el("lab-tpl-chips")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-tpl]");
    if (!btn) return;
    labTplKey = btn.dataset.tpl;
    for (const b of el("lab-tpl-chips").querySelectorAll("button[data-tpl]")) {
      b.classList.toggle("is-active", b.dataset.tpl === labTplKey);
    }
    const tpl = LAB_TEMPLATES[labTplKey] || LAB_TEMPLATES.home;
    el("lab-tpl-url").placeholder = tpl.placeholder;
    if (!el("lab-tpl-name").value.trim()) el("lab-tpl-name").placeholder = `如：${tpl.name}`;
  });

  el("lab-tpl-save")?.addEventListener("click", () => {
    const card = buildLabTemplateCard();
    if (!card) return;
    const saved = commitCards((draft) => {
      draft.unshift(card);
      return draft;
    });
    if (!saved) return;
    renderWallet();
    renderWriteSources();
    el("lab-tpl-url").value = "";
    closeToolSheet?.();
    showToast(`已将「${card.name}」保存到卡包`, false);
  });

  el("lab-tpl-write")?.addEventListener("click", () => {
    const card = buildLabTemplateCard();
    if (!card) return;
    const saved = commitCards((draft) => {
      draft.unshift(card);
      return draft;
    });
    if (!saved) return;
    renderWallet();
    el("lab-tpl-url").value = "";
    closeToolSheet?.();
    openDetail(null);
    selectWriteWithCard(card.id);
    showToast(`已创建并选中「${card.name}」，将贴纸贴近背面即可写入`, false);
  });

  return {
    stopLabTools,
    handleLabTagScanned,
    handleLabTagWritten,
    syncLabButtons,
  };
}
