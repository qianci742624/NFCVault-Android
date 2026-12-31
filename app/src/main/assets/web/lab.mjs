/**
 * lab.mjs — 贴纸深度体检、一碰克隆 (NDEF)、永久只读锁定、
 * 电子名片 / 访客 Wi-Fi、音乐唱片自动识别与直达开播模板。
 */

import { bridge, hwState, registerVaultEvents } from "./nfc.mjs";
import { logError, matchesUnavailableScope, setStatusLine } from "./storage.mjs";
import {
  generateCardId,
  getDefaultCardColor,
  getDefaultCardPattern,
  hasExplicitDefaultCardColor,
} from "./app_state.mjs";

// Preserve a complete URI, including nested links and balanced punctuation.
// Shared prose still uses the existing parser. The native encoder validates the URI.
export function resolveCardUrl(input) {
  const raw = String(input || "").trim();
  if (/^[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+$/i.test(raw)) return raw;
  return parseSharedLinkText(raw).url || raw;
}

function extractBalancedGuillemetTitle(raw) {
  const start = raw.indexOf("《");
  if (start < 0) return "";
  let depth = 0;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "《") depth += 1;
    else if (ch === "》") {
      depth -= 1;
      if (depth === 0) return raw.slice(start + 1, i).trim();
    }
  }
  const fallback = raw.match(/《([^《》]{1,48})》/);
  return fallback ? fallback[1].trim() : "";
}

function stripNestedGuillemetNote(title) {
  const trimmed = String(title || "").trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(/\s*[(\（][^()\（\）]*《[^》]+》[^()\（\）]*[)\）]\s*$/, "").trim();
  return stripped || trimmed;
}

export function parseSharedLinkText(rawInput) {
  const raw = String(rawInput || "").trim();
  if (!raw) return { url: "", title: "" };
  let title = "";
  const biliMatch = raw.match(/【(.+?)\s*[-—]\s*哔哩哔哩】/);
  if (biliMatch) {
    title = biliMatch[1].trim().slice(0, 48);
  } else {
    const outerTitle = extractBalancedGuillemetTitle(raw);
    if (outerTitle) title = stripNestedGuillemetNote(outerTitle).slice(0, 48);
  }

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
function parseHttpUrlSafe(raw) {
  if (!/^https?:\/\//i.test(raw)) return null;
  try {
    const u = new URL(raw);
    if (u.username || u.password) return null;
    return u;
  } catch {
    return null;
  }
}

function matchesMediaDomain(host, domain) {
  const h = String(host || "").trim().toLowerCase().replace(/\.$/, "");
  const d = String(domain || "").trim().toLowerCase().replace(/\.$/, "");
  return Boolean(h) && (h === d || h.endsWith("." + d));
}

function parseNetEasePathAndId(parsed) {
  const combined = `${parsed.pathname || ""}${parsed.search || ""}${parsed.hash || ""}`;
  const explicit = combined.match(/\/(song|playlist|album|djradio|program)(?:\/|\?[^"'<>\s]*?\bid=)(\d+)/i);
  if (explicit) {
    return { type: explicit[1].toLowerCase(), id: explicit[2] };
  }
  const idParam = parsed.searchParams.get("id") || combined.match(/[?&]id=(\d+)/i)?.[1] || "";
  if (!/^\d+$/.test(idParam)) return null;
  const pathRef = `${parsed.pathname || ""}${parsed.hash || ""}`.toLowerCase();
  if (pathRef.includes("/playlist")) return { type: "playlist", id: idParam };
  if (pathRef.includes("/album")) return { type: "album", id: idParam };
  if (pathRef.includes("/program")) return { type: "program", id: idParam };
  if (pathRef.includes("/djradio")) return { type: "djradio", id: idParam };
  return { type: "song", id: idParam };
}

function canonicalizeMediaUrl(url) {
  const parsed = parseHttpUrlSafe(url);
  if (!parsed) return url;
  const host = parsed.hostname.toLowerCase();
  if (matchesMediaDomain(host, "music.163.com")) {
    const ne = parseNetEasePathAndId(parsed);
    if (ne) return `https://music.163.com/${ne.type}?id=${ne.id}`;
  }
  if (matchesMediaDomain(host, "open.spotify.com")) {
    const m = parsed.pathname.match(/\/(track|playlist|album|episode|show|artist)\/([A-Za-z0-9]+)/i);
    if (m) return `https://open.spotify.com/${m[1].toLowerCase()}/${m[2]}`;
  }
  if (matchesMediaDomain(host, "bilibili.com")) {
    const bv = parsed.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/i);
    if (bv) return `https://www.bilibili.com/video/${bv[1]}`;
    const av = parsed.pathname.match(/\/video\/av(\d+)/i);
    if (av) return `https://www.bilibili.com/video/av${av[1]}`;
  }
  if (matchesMediaDomain(host, "youtu.be")) {
    const yt = parsed.pathname.match(/^\/([A-Za-z0-9_-]{6,20})(?:\/|$)/);
    if (yt) return `https://www.youtube.com/watch?v=${yt[1]}`;
  }
  if (matchesMediaDomain(host, "youtube.com")) {
    const v = parsed.searchParams.get("v");
    if (v && /^[A-Za-z0-9_-]{6,20}$/.test(v)) return `https://www.youtube.com/watch?v=${v}`;
    const sh = parsed.pathname.match(/\/shorts\/([A-Za-z0-9_-]{6,20})/i);
    if (sh) return `https://www.youtube.com/shorts/${sh[1]}`;
  }
  return url;
}

export function resolveMusicCardTarget(rawInput) {
  const { url: rawUrl, title } = parseSharedLinkText(rawInput);
  if (!rawUrl) return null;
  const cleanUrl = canonicalizeMediaUrl(rawUrl);
  const lower = cleanUrl.toLowerCase();
  const parsed = parseHttpUrlSafe(cleanUrl);
  const host = parsed ? parsed.hostname.toLowerCase() : "";

  let platform = "web";
  let defaultName = "音乐 / 快捷链接";
  let theme = "alipay";
  let detectedPkg = "";
  let directScheme = "";
  let directLabel = "";

  if (matchesMediaDomain(host, "music.163.com") || matchesMediaDomain(host, "163cn.tv") || lower.startsWith("orpheus://")) {
    platform = "netease";
    defaultName = "网易云音乐";
    theme = "crimson";
    detectedPkg = "com.netease.cloudmusic";
    if (lower.startsWith("orpheus://")) {
      directScheme = cleanUrl;
      directLabel = "网易云直达协议";
    } else if (parsed && matchesMediaDomain(host, "music.163.com")) {
      const ne = parseNetEasePathAndId(parsed);
      if (ne) {
        if (ne.type === "playlist") {
          directScheme = `orpheus://playlist/${ne.id}`;
          directLabel = "网易云歌单直达客户端";
        } else if (ne.type === "album") {
          directScheme = `orpheus://album/${ne.id}`;
          directLabel = "网易云专辑直达客户端";
        } else if (ne.type === "djradio" || ne.type === "program") {
          directScheme = `orpheus://djradio/${ne.id}`;
          directLabel = "网易云播客直达客户端";
        } else {
          directScheme = `orpheus://song/${ne.id}/?autoplay=1`;
          directLabel = "网易云单曲直达自动播放";
        }
      }
    }
  } else if (
    matchesMediaDomain(host, "open.spotify.com") ||
    matchesMediaDomain(host, "spotify.link") ||
    matchesMediaDomain(host, "spoti.fi") ||
    lower.startsWith("spotify:")
  ) {
    platform = "spotify";
    defaultName = "Spotify";
    theme = "sage";
    detectedPkg = "com.spotify.music";
    if (lower.startsWith("spotify:")) {
      directScheme = cleanUrl;
      directLabel = "Spotify 直达协议";
    } else if (parsed && matchesMediaDomain(host, "open.spotify.com")) {
      const m = parsed.pathname.match(/\/(track|playlist|album|episode|show|artist)\/([A-Za-z0-9]+)/i);
      if (m) {
        const type = m[1].toLowerCase();
        directScheme = (type === "track" || type === "episode" || type === "artist")
          ? `spotify:${type}:${m[2]}`
          : `spotify:${type}:${m[2]}:play`;
        directLabel = "Spotify 直达开播";
      }
    }
  } else if (matchesMediaDomain(host, "y.qq.com") || lower.startsWith("qqmusic://")) {
    platform = "qqmusic";
    defaultName = "QQ 音乐";
    theme = "wechat";
    detectedPkg = "com.tencent.qqmusic";
    if (lower.startsWith("qqmusic://")) {
      directScheme = cleanUrl;
      directLabel = "QQ 音乐直达协议";
    } else if (parsed) {
      const detailTok = parsed.pathname.match(/songDetail\/([A-Za-z0-9]+)/i)?.[1] || "";
      const mid = (detailTok && !/^\d+$/.test(detailTok) ? detailTok : "") || parsed.searchParams.get("songmid") || "";
      const rawSid = parsed.searchParams.get("songid") || (detailTok && /^\d+$/.test(detailTok) ? detailTok : "") || "";
      const sid = /^\d+$/.test(rawSid) ? rawSid : "";
      if (mid && /^[A-Za-z0-9]{1,64}$/.test(mid)) {
        const p = JSON.stringify({ song: [{ type: "0", songmid: mid }], action: "play" });
        directScheme = `qqmusic://qq.com/media/playSonglist?p=${encodeURIComponent(p)}`;
        directLabel = "QQ 音乐直达自动播放";
      } else if (sid) {
        const p = JSON.stringify({ song: [{ type: "0", songid: Number(sid) }], action: "play" });
        directScheme = `qqmusic://qq.com/media/playSonglist?p=${encodeURIComponent(p)}`;
        directLabel = "QQ 音乐直达自动播放";
      }
    }
  } else if (matchesMediaDomain(host, "bilibili.com") || matchesMediaDomain(host, "b23.tv") || lower.startsWith("bilibili://")) {
    platform = "bilibili";
    defaultName = "B 站视频";
    theme = "crimson";
    detectedPkg = "tv.danmaku.bili";
    if (lower.startsWith("bilibili://")) {
      directScheme = cleanUrl;
      directLabel = "B 站客户端直达";
    } else if (parsed && matchesMediaDomain(host, "bilibili.com")) {
      const bv = parsed.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/i);
      const av = parsed.pathname.match(/\/video\/av(\d+)/i);
      if (bv) {
        directScheme = `bilibili://video/${bv[1]}`;
        directLabel = "B 站客户端直达播放";
      } else if (av) {
        directScheme = `bilibili://video/${av[1]}`;
        directLabel = "B 站客户端直达播放";
      }
    }
  } else if (matchesMediaDomain(host, "music.apple.com")) {
    platform = "apple";
    defaultName = "Apple Music";
    theme = "crimson";
    detectedPkg = "com.apple.android.music";
  } else if (matchesMediaDomain(host, "youtube.com") || matchesMediaDomain(host, "youtu.be")) {
    platform = "youtube";
    defaultName = "YouTube";
    theme = "crimson";
    detectedPkg = "com.google.android.youtube";
  }

  const isKnownShortLink =
    matchesMediaDomain(host, "163cn.tv") ||
    matchesMediaDomain(host, "b23.tv") ||
    matchesMediaDomain(host, "spotify.link") ||
    matchesMediaDomain(host, "spoti.fi") ||
    (matchesMediaDomain(host, "y.qq.com") && !directScheme);
  const sourceHttpsUrl = parsed
    ? (parsed.protocol === "https:"
      ? cleanUrl
      : (detectedPkg && parsed.protocol === "http:" ? cleanUrl.replace(/^http:\/\//i, "https://") : ""))
    : "";
  if (directScheme) {
    return {
      finalUri: directScheme,
      sourceHttpsUrl,
      aarPkg: detectedPkg,
      directScheme,
      isShortLink: false,
      theme,
      defaultName,
      extractedTitle: title,
      note: `${directLabel}：${directScheme}`,
    };
  }

  return {
    finalUri: cleanUrl,
    sourceHttpsUrl,
    aarPkg: detectedPkg,
    directScheme: "",
    isShortLink: isKnownShortLink,
    theme,
    defaultName,
    extractedTitle: title,
    note: isKnownShortLink
      ? `已识别 ${defaultName}短链，开启「自动联网解析与抓封面」将展开直达协议`
      : detectedPkg
        ? `已识别 ${defaultName}，精简链并强绑定客户端`
        : `已提取纯链接：${cleanUrl.slice(0, 46)}`,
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
    recordStickerOutcome,
    closeToolSheet,
    shouldRememberTemplateDraft,
    onInlineFormMutated,
    setFormStatus,
    getActiveNameInput,
    stopProTools,
  } = ctx;

  let labMode = null;
  let labWriteSeq = 0;
  let labWriteSessionId = "";
  const labSeenOps = new Set();
  let labHceKind = "vcard";
  let labHceActive = false;
  let lastMusicDirectScheme = "";
  const pendingMusicMetaByCardId = new Map();

  function setLabStatus(id, text, state = "") {
    setStatusLine(el(id), text, state);
  }


  function syncLabButtons() {
    const lkBtn = el("lab-lock-btn");
    if (lkBtn) lkBtn.textContent = labMode === "lock" ? "取消锁定" : "锁定贴纸";
    const wpBtn = el("lab-wipe-btn");
    if (wpBtn) wpBtn.textContent = labMode === "wipe" ? "取消清空" : "清空 NDEF 内容";
    const fmtBtn = el("lab-format-btn");
    if (fmtBtn) fmtBtn.textContent = labMode === "format" ? "取消格式化" : "格式化空白贴纸";
  }

  function stopLabTools(silent = false) {
    const prev = labMode;
    labMode = null;
    labWriteSessionId = "";
    if (prev === "lock" || prev === "wipe" || prev === "format") {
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


  function handleLabTagWritten(res) {
    const resSid = String(res?.sessionId || "");
    const isLabSid = resSid.startsWith("lab_lock_") || resSid.startsWith("lab_wipe_") || resSid.startsWith("lab_format_");
    const activeMode = labMode;
    if (activeMode !== "lock" && activeMode !== "wipe" && activeMode !== "format") {
      return isLabSid;
    }
    if (!labWriteSessionId || !resSid || resSid !== labWriteSessionId) {
      return isLabSid;
    }
    if (res?.label && res.label !== activeMode) {
      return isLabSid;
    }
    const opId = res?.opId;
    if (opId !== undefined && opId !== null && String(opId) !== "") {
      const key = `${labWriteSessionId}:${opId}`;
      if (labSeenOps.has(key)) return true;
      labSeenOps.add(key);
      if (labSeenOps.size > 200) {
        const first = labSeenOps.values().next().value;
        labSeenOps.delete(first);
      }
    }

    if (activeMode !== "lock") recordStickerOutcome?.(res, activeMode);
    const ok = Boolean(res?.ok);
    const msg = res?.message || (ok ? "操作成功" : "操作失败");
    labMode = null;
    labWriteSessionId = "";
    syncLabButtons();
    const statusId = activeMode === "lock" ? "lab-lock-status" : "lab-erase-status";
    setLabStatus(statusId, msg, ok ? "ok" : "error");
    return true;
  }

  function buildLabHcePayload() {
    if (labHceKind === "vcard") {
      const name = el("lab-vc-name").value.trim();
      const phone = el("lab-vc-phone").value.trim();
      const email = el("lab-vc-email").value.trim();
      const url = el("lab-vc-url").value.trim();
      if (!name && !phone && !email && !url) {
        setLabStatus("lab-hce-status", "请至少填写一项名片信息", "error");
        showToast("请至少填写一项名片信息", true);
        return null;
      }
      const b64 = bridge?.encodeVcard?.(name, phone, email, url) || "";
      if (!b64) {
        setLabStatus("lab-hce-status", "电子名片编码失败", "error");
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
    const ssid = el("lab-wf-ssid").value;
    const pass = el("lab-wf-pass").value;
    if (!ssid.trim()) {
      setLabStatus("lab-hce-status", "请填写 Wi-Fi 名称", "error");
      showToast("请填写 Wi-Fi 名称", true);
      return null;
    }
    const b64 = bridge?.encodeNdef?.("wifi", ssid, pass) || "";
    if (!b64) {
      setLabStatus("lab-hce-status", "Wi-Fi 配置编码失败", "error");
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

  function buildLabTemplateCard(overrideName = "", opts = {}) {
    const rawInput = (el("lab-tpl-url")?.value || "").trim();
    if (!rawInput) {
      setFormStatus?.("请先粘贴分享链接或分享口令", true);
      showToast("请先粘贴分享链接或分享口令", true);
      return null;
    }
    const resolved = resolveMusicCardTarget(rawInput);
    if (!resolved || !resolved.finalUri) {
      setFormStatus?.("未识别到有效链接，请检查输入", true);
      showToast("未识别到有效链接，请检查输入", true);
      return null;
    }
    const activeNameEl = getActiveNameInput ? getActiveNameInput() : el("card-name");
    const manualName = opts.explicitName !== undefined
      ? String(opts.explicitName || "").trim()
      : String(overrideName || activeNameEl?.value || "").trim();
    const allowAutoReplaceTitle = Boolean(opts.replaceTitleWhenUnchanged && manualName && manualName === opts.initialEditName);
    const name = (allowAutoReplaceTitle && resolved.extractedTitle)
      ? resolved.extractedTitle
      : (manualName || resolved.extractedTitle || resolved.defaultName);
    const b64 = resolved.aarPkg
      ? (bridge?.encodeMultiNdef?.(JSON.stringify([{ type: "url", value1: resolved.finalUri }]), resolved.aarPkg) || "")
      : (bridge?.encodeNdef?.("url", resolved.finalUri, "") || "");
    if (!b64) {
      setFormStatus?.("链接编码失败，请检查格式", true);
      showToast("链接编码失败，请检查格式", true);
      return null;
    }
    const cardId = generateCardId();
    if (pendingMusicMetaByCardId.size > 16) pendingMusicMetaByCardId.clear();
    pendingMusicMetaByCardId.set(cardId, {
      sourceHttpsUrl: resolved.sourceHttpsUrl || "",
      canUpdateTitle: (!manualName && !resolved.extractedTitle) || (allowAutoReplaceTitle && !resolved.extractedTitle),
      initialName: name,
      canUpgradeLink: !resolved.directScheme,
      originalPayload: resolved.finalUri,
      usedDefaultTheme: !hasExplicitDefaultCardColor(),
      replaceExistingCover: Boolean(opts.replaceExistingCover),
    });
    return {
      id: cardId,
      name,
      kind: "url",
      sceneKind: "music-tpl",
      summary: resolved.finalUri,
      theme: hasExplicitDefaultCardColor() ? getDefaultCardColor() : resolved.theme,
      pattern: getDefaultCardPattern(),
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

  el("lab-lock-btn")?.addEventListener("click", () => {
    if (labMode === "lock") {
      stopLabTools(true);
      setLabStatus("lab-lock-status", "");
      return;
    }
    if (!hwState.nfcEnabled) { setLabStatus("lab-lock-status", "请先开启系统 NFC", "error"); return showToast("请先开启系统 NFC", true); }
    if (typeof bridge?.startWriteModeWithGuard !== "function") {
      setLabStatus("lab-lock-status", "当前环境不支持安全会话锁定", "error");
      return showToast("当前环境不支持安全会话锁定", true);
    }
    confirmTask(
      "确认永久只读锁定？",
      "此操作物理不可逆！锁死后该贴纸将永久变为只读，任何工具都无法再次修改或清空。请确认当前贴纸内容已无误。",
      "确认进入锁定",
      () => {
        stopProTools?.(true);
        stopLabTools(true);
        const emptyB64 = bridge?.encodeNdef?.("empty", "", "") || "";
        if (!emptyB64) { setLabStatus("lab-lock-status", "初始化锁定指令失败", "error"); return showToast("初始化锁定指令失败", true); }
        const sid = `lab_lock_${++labWriteSeq}_${Date.now().toString(36)}`;
        const ok = bridge.startWriteModeWithGuard(emptyB64, "lock", sid, "");
        if (!ok) { setLabStatus("lab-lock-status", "无法启动锁定模式", "error"); return showToast("无法启动锁定模式", true); }
        labMode = "lock";
        labWriteSessionId = sid;
        syncLabButtons();
        setLabStatus("lab-lock-status", "已就绪：请将要永久锁死的贴纸贴近手机背面…", "error");
      },
      true
    );
  });

  function armLabWriteOp(opMode, title, desc, confirmLabel, readyText) {
    if (labMode === opMode) {
      stopLabTools(true);
      setLabStatus("lab-erase-status", "");
      return;
    }
    if (!hwState.nfcEnabled) {
      setLabStatus("lab-erase-status", "请先开启系统 NFC", "error");
      return;
    }
    if (typeof bridge?.startWriteModeWithGuard !== "function") {
      setLabStatus("lab-erase-status", "当前环境不支持安全会话写入", "error");
      return;
    }
    confirmTask(
      title,
      desc,
      confirmLabel,
      () => {
        stopProTools?.(true);
        stopLabTools(true);
        const emptyB64 = bridge?.encodeNdef?.("empty", "", "") || "";
        if (!emptyB64) {
          setLabStatus("lab-erase-status", "初始化空 NDEF 指令失败", "error");
          return;
        }
        const sid = `lab_${opMode}_${++labWriteSeq}_${Date.now().toString(36)}`;
        const ok = bridge.startWriteModeWithGuard(emptyB64, opMode, sid, "");
        if (!ok) {
          setLabStatus("lab-erase-status", "无法启动写入模式，请检查系统 NFC", "error");
          return;
        }
        labMode = opMode;
        labWriteSessionId = sid;
        syncLabButtons();
        setLabStatus("lab-erase-status", readyText);
      },
      true
    );
  }

  el("lab-wipe-btn")?.addEventListener("click", () => {
    armLabWriteOp(
      "wipe",
      "确认清空贴纸 NDEF？",
      "将向可写贴纸写入空白 NDEF 记录并覆盖原有内容（仅作用于可写贴纸，不改变物理锁定位）。",
      "确认进入清空",
      "已就绪：请将要清空的可写 NFC 贴纸贴近手机背面…"
    );
  });

  el("lab-format-btn")?.addEventListener("click", () => {
    armLabWriteOp(
      "format",
      "确认格式化空白贴纸？",
      "仅对尚未初始化 NDEF 的空白贴纸生效；若贴纸已支持 NDEF 将自动拦截不改原内容。",
      "确认进入格式化",
      "已就绪：请将未格式化的空白 NFC 贴纸贴近手机背面…"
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
    if (!hwState.nfcEnabled) { setLabStatus("lab-hce-status", "请先开启系统 NFC", "error"); return showToast("请先开启系统 NFC", true); }
    const built = buildLabHcePayload();
    if (!built) return;
    stopProTools?.(true);
    stopLabTools(true);
    const ok = bridge?.activateHceCard?.("__lab_hce__", built.name || "NFC 贴纸", built.ndefBase64);
    if (!ok) { setLabStatus("lab-hce-status", "无法启动 HCE 模拟", "error"); return showToast("无法启动 HCE 模拟", true); }
    labHceActive = true;
    el("lab-hce-start").textContent = "停止模拟";
    setLabStatus("lab-hce-status", `正在模拟「${built.name}」，请让对方手机背面贴近本机…`, "ok");
  });

  el("lab-hce-save")?.addEventListener("click", () => {
    const built = buildLabHcePayload();
    if (!built) return;
    const newCard = {
      id: generateCardId(),
      name: built.name,
      kind: built.kind,
      summary: built.payloadText,
      theme: hasExplicitDefaultCardColor() ? getDefaultCardColor() : (labHceKind === "vcard" ? "alipay" : "sage"),
      pattern: getDefaultCardPattern(),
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

  function updateMusicPreview() {
    const rawInput = (el("lab-tpl-url")?.value || "").trim();
    const rowEl = el("lab-tpl-preview-row");
    const previewEl = el("lab-tpl-preview");
    const copyBtn = el("lab-tpl-copy-scheme");
    if (!rawInput) {
      lastMusicDirectScheme = "";
      if (rowEl) rowEl.hidden = true;
      if (previewEl) previewEl.textContent = "";
      if (copyBtn) copyBtn.hidden = true;
      onInlineFormMutated?.();
      return;
    }
    const resolved = resolveMusicCardTarget(rawInput);
    if (!resolved) {
      lastMusicDirectScheme = "";
      if (rowEl) rowEl.hidden = true;
      if (previewEl) previewEl.textContent = "";
      if (copyBtn) copyBtn.hidden = true;
      onInlineFormMutated?.();
      return;
    }
    lastMusicDirectScheme = resolved.directScheme || "";
    if (rowEl) rowEl.hidden = false;
    if (previewEl) previewEl.textContent = resolved.note || "";
    if (copyBtn) copyBtn.hidden = !lastMusicDirectScheme;
    onInlineFormMutated?.();
  }

  function clearTemplateForm(kind = "") {
    if (!kind || kind === "music-tpl") {
      if (el("lab-tpl-url")) el("lab-tpl-url").value = "";
      lastMusicDirectScheme = "";
      if (el("lab-tpl-preview-row")) el("lab-tpl-preview-row").hidden = true;
      if (el("lab-tpl-preview")) el("lab-tpl-preview").textContent = "";
      if (el("lab-tpl-copy-scheme")) el("lab-tpl-copy-scheme").hidden = true;
    }
    if (!kind || kind === "vcard-wifi") {
      for (const id of ["lab-vc-name", "lab-vc-phone", "lab-vc-email", "lab-vc-url", "lab-wf-ssid", "lab-wf-pass"]) {
        if (el(id)) el(id).value = "";
      }
      setLabStatus("lab-hce-status", "");
    }
  }

  el("lab-tpl-url")?.addEventListener("input", updateMusicPreview);

  el("lab-tpl-copy-scheme")?.addEventListener("click", () => {
    if (!lastMusicDirectScheme) return;
    bridge?.copyText?.(lastMusicDirectScheme);
    showToast("已复制直达播放协议（可用于 iOS 快捷指令 NFC 自动化）", false);
  });

  const pendingCoversByUrl = new Map();

  function maybeFetchMusicCover(card, sourceHttpsUrl = "", candidateCardId = "", opts = {}) {
    const want = opts.force === true || Boolean(el("lab-tpl-fetch-cover")?.checked);
    const lookupKey = (candidateCardId && pendingMusicMetaByCardId.has(candidateCardId))
      ? candidateCardId
      : (card?.id && pendingMusicMetaByCardId.has(card.id) ? card.id : "");
    const meta = (lookupKey ? pendingMusicMetaByCardId.get(lookupKey) : null) || {
      sourceHttpsUrl: "",
      canUpdateTitle: false,
      initialName: card?.name || "",
      canUpgradeLink: false,
      originalPayload: card?.payloadText || "",
      usedDefaultTheme: false,
      replaceExistingCover: false,
    };
    if (lookupKey) pendingMusicMetaByCardId.delete(lookupKey);
    const rawCandidate = String(sourceHttpsUrl || meta.sourceHttpsUrl || "").trim();
    const fallbackUrl = String(card?.payloadText || card?.summary || "").trim();
    const url = /^https:\/\//i.test(rawCandidate)
      ? rawCandidate
      : (/^https:\/\//i.test(fallbackUrl) ? fallbackUrl : "");
    if (!want || !url || typeof bridge?.fetchCoverImageAsync !== "function") return;
    const queue = pendingCoversByUrl.get(url) || [];
    queue.push({
      cardId: card.id,
      canUpdateTitle: Boolean(meta.canUpdateTitle),
      initialName: String(meta.initialName || card.name || ""),
      canUpgradeLink: Boolean(meta.canUpgradeLink),
      originalPayload: String(meta.originalPayload || card.payloadText || ""),
      usedDefaultTheme: Boolean(meta.usedDefaultTheme),
      replaceExistingCover: Boolean(opts.replaceExistingCover || meta.replaceExistingCover),
    });
    pendingCoversByUrl.set(url, queue);
    try {
      bridge.fetchCoverImageAsync(url);
      showToast("正在后台解析直达协议与封面…", false);
    } catch (err) {
      queue.pop();
      if (!queue.length) pendingCoversByUrl.delete(url);
      logError("lab.fetchCover", err);
    }
  }

  registerVaultEvents({
    onCoverFetched(res) {
      const srcUrl = String(res?.sourceUrl || "").trim();
      let pending = null;
      if (srcUrl && pendingCoversByUrl.has(srcUrl)) {
        const q = pendingCoversByUrl.get(srcUrl);
        pending = q.shift() || null;
        if (!q.length) pendingCoversByUrl.delete(srcUrl);
      } else if (!srcUrl && pendingCoversByUrl.size === 1) {
        const [[onlyUrl, q]] = pendingCoversByUrl.entries();
        pending = q.shift() || null;
        if (!q.length) pendingCoversByUrl.delete(onlyUrl);
      }
      const newBgFile = res?.ok && res?.fileName ? String(res.fileName) : "";
      if (!pending || !pending.cardId) {
        if (newBgFile) {
          try { bridge?.deleteCardImage?.(newBgFile); } catch (err) { logError("lab.cleanupOrphanCover", err); }
        }
        return;
      }

      const fetchedTitle = String(res?.title || "").trim().slice(0, 48);
      const resolvedUrl = String(res?.resolvedUrl || "").trim();
      const upgraded = pending.canUpgradeLink && resolvedUrl ? resolveMusicCardTarget(resolvedUrl) : null;
      let upgradedB64 = "";
      if (upgraded?.directScheme) {
        upgradedB64 = upgraded.aarPkg
          ? (bridge?.encodeMultiNdef?.(JSON.stringify([{ type: "url", value1: upgraded.finalUri }]), upgraded.aarPkg) || "")
          : (bridge?.encodeNdef?.("url", upgraded.finalUri, "") || "");
      }

      let mutated = false;
      let bgApplied = false;
      let replacedOldBg = "";
      let activeHceRefresh = null;
      const ok = commitCards((draft) => {
        const c = draft.find((x) => x.id === pending.cardId);
        if (!c) return draft;
        if (newBgFile && (!c.bgImage || c.bgImage === newBgFile || pending.replaceExistingCover)) {
          if (c.bgImage && c.bgImage !== newBgFile) replacedOldBg = c.bgImage;
          c.bgImage = newBgFile;
          c.bgStyle = { opacity: 100, scale: 100, scrim: 35, blur: 0, posX: 50, posY: 50 };
          bgApplied = true;
          mutated = true;
        }
        if (fetchedTitle && pending.canUpdateTitle && c.name === pending.initialName) {
          c.name = fetchedTitle;
          mutated = true;
        }
        if (
          upgraded?.directScheme &&
          upgradedB64 &&
          c.kind === "url" &&
          c.payloadText === pending.originalPayload
        ) {
          c.payloadText = upgraded.finalUri;
          c.summary = upgraded.finalUri;
          c.aarPkg = upgraded.aarPkg || c.aarPkg || "";
          c.ndefBase64 = upgradedB64;
          if (pending.usedDefaultTheme && c.theme === "alipay" && upgraded.theme && upgraded.theme !== "alipay") {
            c.theme = upgraded.theme;
          }
          if (c.id === hwState.activeHceId) {
            activeHceRefresh = { id: c.id, name: c.name || "NFC 贴纸", b64: upgradedB64 };
          }
          mutated = true;
        }
        if (mutated) c.updatedAt = Date.now();
        return draft;
      }, { silent: true, candidateImagesToClean: replacedOldBg ? [replacedOldBg] : [] });
      if (ok && activeHceRefresh) {
        bridge?.activateHceCard?.(activeHceRefresh.id, activeHceRefresh.name, activeHceRefresh.b64);
      }

      if (newBgFile && (!ok || !bgApplied)) {
        try { bridge?.deleteCardImage?.(newBgFile); } catch (err) { logError("lab.cleanupUnusedCover", err); }
      }
      if (ok && mutated) {
        renderWallet();
        renderWriteSources();
        showToast(bgApplied ? "已自动应用专辑/视频封面与直达信息" : "已自动更新直达协议与歌名", false);
      } else if (res?.error) {
        showToast(`未获取到封面（${res.error}），已保持纯色卡面`, false);
      }
    },
  });

  function handleReaderUnavailable(info) {
    if (!labMode) return false;
    if (!matchesUnavailableScope(info, {
      modes: ["write"],
      sessionKey: "writeSessionId",
      activeSessionId: labWriteSessionId,
    })) {
      return false;
    }
    const prevMode = labMode;
    labMode = "";
    labWriteSessionId = "";
    syncLabButtons();
    const statusId = prevMode === "lock" ? "lab-lock-status" : "lab-erase-status";
    const msg = prevMode === "lock"
      ? "NFC 读卡器启动失败，已取消锁定等待，请重新确认后再试"
      : "NFC 读卡器启动失败，已取消等待，请重试";
    setLabStatus(statusId, msg, "error");
    return true;
  }

  return {
    stopLabTools,
    isWriteActive: () => labMode === "lock" || labMode === "wipe" || labMode === "format",
    handleLabTagWritten,
    handleReaderUnavailable,
    syncLabButtons,
    clearTemplateForm,
    buildMusicCard: buildLabTemplateCard,
    maybeFetchMusicCover,
    updateMusicPreview,
    resolveMusicCardTarget,
  };
}
