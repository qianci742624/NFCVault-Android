/**
 * lab.mjs — 贴纸深度体检、一碰克隆 (NDEF)、永久只读锁定、
 * 电子名片 / 访客 Wi-Fi、音乐唱片自动识别与直达开播模板。
 */

import { bridge, hwState, registerVaultEvents } from "./nfc.mjs";
import { logError } from "./storage.mjs";

export function parseSharedLinkText(rawInput) {
  const raw = String(rawInput || "").trim();
  if (!raw) return { url: "", title: "" };
  const titleMatch = raw.match(/《([^《》]{1,30})》/);
  const title = titleMatch ? titleMatch[1].trim() : "";

  const httpMatch = raw.match(/https?:\/\/[^\s"'<>]+/i);
  if (httpMatch) {
    const cleanUrl = httpMatch[0].replace(/[)\]\}。，,;！!]+$/, "");
    return { url: cleanUrl, title };
  }
  const schemeMatch = raw.match(/[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>]+/);
  if (schemeMatch) {
    return { url: schemeMatch[0].replace(/[)\]\}。，,;！!]+$/, ""), title };
  }
  const bvMatch = raw.match(/\b(BV[0-9A-Za-z]{8,14})\b/);
  if (bvMatch) {
    return { url: `https://www.bilibili.com/video/${bvMatch[1]}`, title };
  }
  return { url: raw, title };
}

/**
 * Strips heavy social tracking parameters (e.g. NetEase &fx-wechatnew=..., Spotify ?si=..., Bilibili ?spm_id_from=...)
 * into clean canonical HTTPS URLs that fit NTAG213 easily and behave better on iOS Safari.
 */
function canonicalizeMediaUrl(url) {
  const lower = url.toLowerCase();
  if (lower.includes("music.163.com")) {
    const idMatch = url.match(/(?:[?&]id=|\/song\/|\/playlist\/|\/album\/|\/djradio\/)(\d+)/i);
    if (idMatch) {
      const id = idMatch[1];
      if (/playlist/i.test(url)) return `https://music.163.com/playlist?id=${id}`;
      if (/album/i.test(url)) return `https://music.163.com/album?id=${id}`;
      if (/djradio|program/i.test(url)) return `https://music.163.com/djradio?id=${id}`;
      return `https://music.163.com/song?id=${id}`;
    }
  }
  if (lower.includes("open.spotify.com")) {
    const m = url.match(/\/(track|playlist|album)\/([A-Za-z0-9]+)/i);
    if (m) return `https://open.spotify.com/${m[1].toLowerCase()}/${m[2]}`;
  }
  if (lower.includes("bilibili.com")) {
    const bv = url.match(/\/video\/(BV[0-9A-Za-z]+)/i);
    if (bv) return `https://www.bilibili.com/video/${bv[1]}`;
    const av = url.match(/\/video\/av(\d+)/i);
    if (av) return `https://www.bilibili.com/video/av${av[1]}`;
  }
  return url;
}

function resolveMusicCardTarget(rawInput) {
  const { url: rawUrl, title } = parseSharedLinkText(rawInput);
  if (!rawUrl) return null;
  const cleanUrl = canonicalizeMediaUrl(rawUrl);
  const lower = cleanUrl.toLowerCase();

  let platform = "web";
  let defaultName = "音乐 / 快捷链接";
  let theme = "alipay";
  let detectedPkg = "";
  let directScheme = "";
  let directLabel = "";

  if (lower.includes("music.163.com") || lower.startsWith("orpheus://")) {
    platform = "netease";
    defaultName = "网易云音乐";
    theme = "crimson";
    detectedPkg = "com.netease.cloudmusic";
    if (lower.startsWith("orpheus://")) {
      directScheme = cleanUrl;
      directLabel = "网易云直达协议";
    } else {
      const idMatch = cleanUrl.match(/(?:[?&]id=|\/song\/|\/playlist\/|\/album\/|\/djradio\/)(\d+)/i);
      if (idMatch) {
        const id = idMatch[1];
        if (/playlist/i.test(cleanUrl)) {
          directScheme = `orpheus://playlist/${id}`;
          directLabel = "网易云歌单直达客户端";
        } else if (/album/i.test(cleanUrl)) {
          directScheme = `orpheus://album/${id}`;
          directLabel = "网易云专辑直达客户端";
        } else if (/djradio|program/i.test(cleanUrl)) {
          directScheme = `orpheus://djradio/${id}`;
          directLabel = "网易云播客直达客户端";
        } else {
          directScheme = `orpheus://song/${id}/?autoplay=1`;
          directLabel = "网易云单曲直达自动播放";
        }
      }
    }
  } else if (lower.includes("open.spotify.com") || lower.startsWith("spotify:")) {
    platform = "spotify";
    defaultName = "Spotify";
    theme = "sage";
    detectedPkg = "com.spotify.music";
    if (lower.startsWith("spotify:")) {
      directScheme = cleanUrl;
      directLabel = "Spotify 直达协议";
    } else {
      const m = cleanUrl.match(/\/(track|playlist|album)\/([A-Za-z0-9]+)/i);
      if (m) {
        const type = m[1].toLowerCase();
        directScheme = type === "track" ? `spotify:track:${m[2]}` : `spotify:${type}:${m[2]}:play`;
        directLabel = "Spotify 直达开播";
      }
    }
  } else if (lower.includes("y.qq.com") || lower.startsWith("qqmusic://")) {
    platform = "qqmusic";
    defaultName = "QQ 音乐";
    theme = "wechat";
    detectedPkg = "com.tencent.qqmusic";
    if (lower.startsWith("qqmusic://")) {
      directScheme = cleanUrl;
      directLabel = "QQ 音乐直达协议";
    } else {
      const mid = cleanUrl.match(/songDetail\/([A-Za-z0-9]+)/i)?.[1] || cleanUrl.match(/[?&]songmid=([A-Za-z0-9]+)/i)?.[1];
      const sid = cleanUrl.match(/[?&]songid=(\d+)/i)?.[1];
      if (mid) {
        const p = JSON.stringify({ song: [{ type: "0", songmid: mid }], action: "play" });
        directScheme = `qqmusic://qq.com/media/playSonglist?p=${encodeURIComponent(p)}`;
        directLabel = "QQ 音乐直达自动播放";
      } else if (sid) {
        const p = JSON.stringify({ song: [{ type: "0", songid: Number(sid) }], action: "play" });
        directScheme = `qqmusic://qq.com/media/playSonglist?p=${encodeURIComponent(p)}`;
        directLabel = "QQ 音乐直达自动播放";
      }
    }
  } else if (lower.includes("bilibili.com") || lower.includes("b23.tv") || lower.startsWith("bilibili://")) {
    platform = "bilibili";
    defaultName = "B 站视频";
    theme = "crimson";
    detectedPkg = "tv.danmaku.bili";
    if (lower.startsWith("bilibili://")) {
      directScheme = cleanUrl;
      directLabel = "B 站客户端直达";
    } else {
      const bv = cleanUrl.match(/\/video\/(BV[0-9A-Za-z]+)/i);
      const av = cleanUrl.match(/\/video\/av(\d+)/i);
      if (bv) {
        directScheme = `bilibili://video/${bv[1]}`;
        directLabel = "B 站客户端直达播放";
      } else if (av) {
        directScheme = `bilibili://video/${av[1]}`;
        directLabel = "B 站客户端直达播放";
      }
    }
  } else if (lower.includes("music.apple.com")) {
    platform = "apple";
    defaultName = "Apple Music";
    theme = "crimson";
    detectedPkg = "com.apple.android.music";
  }

  if (directScheme) {
    return {
      finalUri: directScheme,
      aarPkg: detectedPkg,
      directScheme,
      theme,
      defaultName,
      extractedTitle: title,
      note: `${directLabel}：${directScheme}`,
    };
  }

  return {
    finalUri: cleanUrl,
    aarPkg: detectedPkg,
    directScheme: "",
    theme,
    defaultName,
    extractedTitle: title,
    note: detectedPkg ? `已识别 ${defaultName}，精简链并强绑定客户端` : `已提取纯链接：${cleanUrl.slice(0, 46)}`,
  };
}

export function createLabController(ctx) {
  const {
    el,
    rootEl,
    showToast,
    confirmTask,
    commitCards,
    renderWallet,
    renderWriteSources,
    openDetail,
    selectWriteWithCard,
    lookupStickerAsset,
    closeToolSheet,
    shouldRememberTemplateDraft,
  } = ctx;

  let labMode = null;
  let labCloneBytes = "";
  let labCloneSummary = "";
  let labCloneCount = 0;
  let labHceKind = "vcard";
  let labHceActive = false;
  let lastMusicDirectScheme = "";

  function setLabStatus(id, text, state = "") {
    const node = el(id);
    if (!node) return;
    node.hidden = !text;
    node.textContent = text || "";
    node.classList.toggle("is-error", state === "error");
    node.classList.toggle("is-ok", state === "ok");
  }

  function clearInspectResult() {
    const panelEl = el("lab-inspect-result");
    if (panelEl) panelEl.hidden = true;
    if (el("insp-chip")) el("insp-chip").textContent = "—";
    if (el("insp-uid")) el("insp-uid").textContent = "—";
    if (el("insp-atqa")) el("insp-atqa").textContent = "—";
    if (el("insp-type")) el("insp-type").textContent = "—";
    if (el("insp-records")) el("insp-records").textContent = "0";
    if (el("insp-summary")) el("insp-summary").textContent = "—";
    if (el("insp-badges")) el("insp-badges").innerHTML = "";
    if (el("insp-cap-wrap")) el("insp-cap-wrap").hidden = true;
    setLabStatus("lab-inspect-status", "");
  }

  function clearTemplateForm(key) {
    if (key === "music-tpl") {
      if (el("lab-tpl-name")) el("lab-tpl-name").value = "";
      if (el("lab-tpl-url")) el("lab-tpl-url").value = "";
      if (el("lab-tpl-fetch-cover")) el("lab-tpl-fetch-cover").checked = false;
      lastMusicDirectScheme = "";
      if (el("lab-tpl-preview-row")) el("lab-tpl-preview-row").hidden = true;
      if (el("lab-tpl-copy-scheme")) el("lab-tpl-copy-scheme").hidden = true;
      setLabStatus("lab-tpl-preview", "");
    } else if (key === "vcard-wifi") {
      for (const id of ["lab-vc-name", "lab-vc-phone", "lab-vc-email", "lab-vc-url", "lab-wf-ssid", "lab-wf-pass"]) {
        if (el(id)) el(id).value = "";
      }
      setLabStatus("lab-hce-status", "安卓原生支持 vCard / Wi-Fi 弹窗；iPhone 后台碰一碰仅自动弹网址");
    }
  }

  function updateMusicPreview() {
    const raw = (el("lab-tpl-url")?.value || "").trim();
    const rowEl = el("lab-tpl-preview-row");
    const copyBtn = el("lab-tpl-copy-scheme");
    if (!raw) {
      lastMusicDirectScheme = "";
      if (rowEl) rowEl.hidden = true;
      if (copyBtn) copyBtn.hidden = true;
      setLabStatus("lab-tpl-preview", "");
      return;
    }
    const resolved = resolveMusicCardTarget(raw);
    if (!resolved) {
      lastMusicDirectScheme = "";
      if (rowEl) rowEl.hidden = true;
      if (copyBtn) copyBtn.hidden = true;
      setLabStatus("lab-tpl-preview", "");
      return;
    }
    if (resolved.extractedTitle && el("lab-tpl-name") && !el("lab-tpl-name").value.trim()) {
      el("lab-tpl-name").value = resolved.extractedTitle;
    }
    lastMusicDirectScheme = resolved.directScheme || "";
    if (rowEl) rowEl.hidden = false;
    if (copyBtn) copyBtn.hidden = !lastMusicDirectScheme;
    setLabStatus("lab-tpl-preview", resolved.note, "ok");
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
      try { bridge?.setScanMode?.(false); } catch (err) { logError("lab.stopScan", err); }
    } else if (prev === "clone-write" || prev === "lock") {
      try { bridge?.stopWriteMode?.(); } catch (err) { logError("lab.stopWrite", err); }
    }
    if (labHceActive) {
      labHceActive = false;
      try { bridge?.stopHceEmulation?.(); } catch (err) { logError("lab.stopHce", err); }
      const hceBtn = el("lab-hce-start");
      if (hceBtn) hceBtn.textContent = "开启 HCE 模拟";
    }
    syncLabButtons();
    if (!silent && prev) showToast("已退出当前贴纸工具", false);
  }

  function handleLabTagScanned(info) {
    if (labMode !== "inspect" && labMode !== "clone-read") return false;
    try { bridge?.setScanMode?.(false); } catch (err) { logError("lab.scanDone", err); }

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
        kind: "vcard",
        name: name ? `名片 · ${name}` : "电子名片",
        payloadText: [name, phone, email, url].filter(Boolean).join(" / "),
        vcName: name,
        vcPhone: phone,
        vcEmail: email,
        vcUrl: url,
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
    const rawInput = el("lab-tpl-url").value.trim();
    if (!rawInput) {
      showToast("请先粘贴分享链接或分享口令", true);
      return null;
    }
    const resolved = resolveMusicCardTarget(rawInput);
    if (!resolved || !resolved.finalUri) {
      showToast("未识别到有效链接，请检查输入", true);
      return null;
    }
    const name = el("lab-tpl-name").value.trim() || resolved.extractedTitle || resolved.defaultName;
    const b64 = resolved.aarPkg
      ? (bridge?.encodeMultiNdef?.(JSON.stringify([{ type: "url", value1: resolved.finalUri }]), resolved.aarPkg) || "")
      : (bridge?.encodeNdef?.("url", resolved.finalUri, "") || "");
    if (!b64) {
      showToast("链接编码失败，请检查格式", true);
      return null;
    }
    return {
      id: "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name,
      kind: "url",
      summary: resolved.finalUri,
      theme: resolved.theme,
      pattern: rootEl.dataset.defaultCardPattern || "none",
      payloadText: resolved.finalUri,
      aarPkg: resolved.aarPkg || "",
      ndefBase64: b64,
      uid: "",
      sak: "",
      atqa: "",
      ats: "",
      bgImage: "",
      bgStyle: null,
      hideInfo: false,
      useCount: 0,
      lastUsedAt: 0,
      pinned: false,
      createdAt: Date.now(),
    };
  }

  el("lab-inspect-btn")?.addEventListener("click", () => {
    if (labMode === "inspect") {
      stopLabTools(true);
      setLabStatus("lab-inspect-status", "");
      return;
    }
    if (!hwState.nfcEnabled) return showToast("请先开启系统 NFC", true);
    clearInspectResult();
    stopLabTools(true);
    labMode = "inspect";
    syncLabButtons();
    setLabStatus("lab-inspect-status", "请将 NFC 贴纸贴近手机背面…", "ok");
    try { bridge?.setScanMode?.(true); } catch (err) { logError("lab.startInspect", err); showToast("无法启动读取模式", true); }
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
    try { bridge?.setScanMode?.(true); } catch (err) { logError("lab.startCloneRead", err); showToast("无法启动读取模式", true); }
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
      try { bridge?.stopHceEmulation?.(); } catch (err) { logError("lab.stopHceBtn", err); }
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
      id: "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name: built.name,
      kind: built.kind,
      summary: built.payloadText,
      theme: labHceKind === "vcard" ? "alipay" : "sage",
      pattern: rootEl.dataset.defaultCardPattern || "none",
      payloadText: built.payloadText,
      wifiPass: built.wifiPass || "",
      vcName: built.vcName || "",
      vcPhone: built.vcPhone || "",
      vcEmail: built.vcEmail || "",
      vcUrl: built.vcUrl || "",
      ndefBase64: built.ndefBase64,
      uid: "",
      sak: "",
      atqa: "",
      ats: "",
      bgImage: "",
      bgStyle: null,
      hideInfo: false,
      useCount: 0,
      lastUsedAt: 0,
      pinned: false,
      createdAt: Date.now(),
    };
    const saved = commitCards((draft) => {
      draft.unshift(newCard);
      return draft;
    });
    if (!saved) return;
    renderWallet();
    renderWriteSources();
    if (!shouldRememberTemplateDraft?.()) clearTemplateForm("vcard-wifi");
    closeToolSheet?.();
    showToast(`已将「${newCard.name}」存入卡包`, false);
  });

  el("lab-tpl-url")?.addEventListener("input", updateMusicPreview);

  el("lab-tpl-copy-scheme")?.addEventListener("click", () => {
    if (!lastMusicDirectScheme) return;
    bridge?.copyText?.(lastMusicDirectScheme);
    showToast("已复制直达播放协议（可用于 iOS 快捷指令 NFC 自动化）", false);
  });

  let pendingCoverCardId = "";
  let pendingCoverUrl = "";

  function maybeFetchMusicCover(card) {
    const want = Boolean(el("lab-tpl-fetch-cover")?.checked);
    const url = card?.payloadText || card?.summary || "";
    if (!want || !url || typeof bridge?.fetchCoverImageAsync !== "function") return;
    pendingCoverCardId = card.id;
    pendingCoverUrl = url;
    try {
      bridge.fetchCoverImageAsync(url);
      showToast("正在后台抓取音乐封面…", false);
    } catch (err) {
      pendingCoverCardId = "";
      logError("lab.fetchCover", err);
    }
  }

  registerVaultEvents({
    onCoverFetched(res) {
      const targetId = pendingCoverCardId;
      pendingCoverCardId = "";
      pendingCoverUrl = "";
      if (!targetId) return;
      if (res?.ok && res?.fileName) {
        const ok = commitCards((draft) => {
          const c = draft.find((x) => x.id === targetId);
          if (c) {
            c.bgImage = res.fileName;
            c.bgStyle = { opacity: 100, scale: 100, scrim: 35, blur: 0, posX: 50, posY: 50 };
          }
          return draft;
        }, { silent: true });
        if (ok) {
          renderWallet();
          renderWriteSources();
          showToast("已自动应用专辑/视频封面为卡背", false);
        }
      } else if (res?.error) {
        showToast(`未获取到封面（${res.error}），已保持纯色卡面`, false);
      }
    },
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
    maybeFetchMusicCover(card);
    if (!shouldRememberTemplateDraft?.()) clearTemplateForm("music-tpl");
    closeToolSheet?.();
    showToast(`已将「${card.name}」存入卡包`, false);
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
    maybeFetchMusicCover(card);
    if (!shouldRememberTemplateDraft?.()) clearTemplateForm("music-tpl");
    closeToolSheet?.();
    openDetail(null);
    selectWriteWithCard(card.id);
    showToast(`已创建「${card.name}」，将贴纸贴近背面即可写入`, false);
  });

  return {
    stopLabTools,
    handleLabTagScanned,
    handleLabTagWritten,
    syncLabButtons,
    clearInspectResult,
    clearTemplateForm,
  };
}
