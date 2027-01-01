/**
 * pro_pure.mjs — Pure domain utilities for NFCVault X Pro Tools.
 * Extracted from pro_tools.mjs in v3.1.0 (346): zero DOM, zero side effects, depends only on ./storage.mjs (escapeHtml).
 */
import { escapeHtml } from "./storage.mjs";

function simpleHash(str) {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function normalizeUid(uid) {
  return String(uid || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase().replace(/(..)(?=.)/g, "$1:");
}

function fmtShortTime(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}


export const SERIAL_MAX_ITEMS = 200;

export function isUnsafeWebOrActionUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return false;
  return /[\x00-\x1f\x7f]/.test(s) || /^(javascript|data|vbscript|file|content|blob|intent):/i.test(s) || s.startsWith("//");
}

/**
 * 纯函数：根据模式（pattern / list）构建批量编号队列并校验上限。
 */
export function buildSerialQueueSpec({
  mode = "pattern",
  template = "",
  start = 1,
  pad = 3,
  count = 10,
  linesText = "",
  maxItems = SERIAL_MAX_ITEMS,
} = {}) {
  if (mode === "list") {
    const lines = String(linesText || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (lines.length > maxItems) {
      return {
        items: [],
        rawLineCount: lines.length,
        error: `清单共 ${lines.length} 条，超过单批 ${maxItems} 条上限，请拆批后再写入`,
      };
    }
    return { items: lines, rawLineCount: lines.length, error: "" };
  }
  const tpl = String(template || "").trim();
  if (!tpl) return { items: [], rawLineCount: 0, error: "" };
  const startNum = Math.max(0, parseInt(String(start ?? "1"), 10) || 0);
  const padWidth = Math.min(8, Math.max(1, parseInt(String(pad ?? "3"), 10) || 1));
  const rawCount = parseInt(String(count ?? "10"), 10) || 0;
  if (rawCount < 1 || rawCount > maxItems) {
    return { items: [], rawLineCount: rawCount, error: `单批数量需在 1–${maxItems} 张之间` };
  }
  const items = [];
  for (let i = 0; i < rawCount; i++) {
    const num = String(startNum + i).padStart(padWidth, "0");
    items.push(tpl.includes("{n}") ? tpl.replaceAll("{n}", num) : `${tpl}${num}`);
  }
  return { items, rawLineCount: items.length, error: "" };
}

export function createSerialQueueState(overrides = {}) {
  return {
    active: false,
    phase: "idle", // idle | waiting | transitioning | paused_unverified | paused_error | paused_encode
    kind: "url",
    queue: [],
    index: 0,
    batchId: "",
    attemptSessionId: "",
    attemptIndex: -1,
    attemptValue: "",
    attemptConsumed: true,
    stats: { verified: 0, skipped: 0, failed: 0, unverified: 0 },
    ...overrides,
  };
}

/**
 * 纯函数：统一从状态推算按钮文案、可跳过标志与汇总提示。
 */
export function summarizeSerialQueue(state) {
  const s = state || createSerialQueueState();
  const total = Array.isArray(s.queue) ? s.queue.length : 0;
  const stats = s.stats || { verified: 0, skipped: 0, failed: 0, unverified: 0 };
  const canSkip = Boolean(
    s.active &&
    ((s.phase === "waiting" && s.attemptSessionId && !s.attemptConsumed) ||
      s.phase === "paused_encode")
  );
  let startLabel = "开始连续写入";
  if (s.active) startLabel = "停止连续写入";
  else if (s.phase === "paused_unverified") startLabel = "等待核对当前条";
  else if (s.phase === "paused_error" && total > 0 && s.index < total) startLabel = `继续写入 (#${s.index + 1})`;

  const showRecovery = Boolean(
    !s.active &&
    (s.phase === "paused_unverified" || s.phase === "paused_error") &&
    total > 0 &&
    s.index < total
  );
  const showConfirmNext = s.phase === "paused_unverified";

  let finishedText = "";
  let finishedLevel = "";
  if (total > 0 && s.index >= total) {
    if (stats.verified === total) {
      finishedText = `全部 ${total} 张序列化标签写入完成！`;
      finishedLevel = "ok";
    } else {
      finishedText =
        `批量队列结束：成功 ${stats.verified} · 跳过 ${stats.skipped}` +
        (stats.failed ? ` · 失败 ${stats.failed}` : "") +
        (stats.unverified ? ` · 待核对 ${stats.unverified}` : "");
      finishedLevel = stats.verified > 0 ? "ok" : "error";
    }
  }

  return {
    total,
    index: s.index,
    stats: { ...stats },
    canSkip,
    startLabel,
    showRecovery,
    showConfirmNext,
    finishedText,
    finishedLevel,
    stopSummaryText: `已停止批量写入（成功 ${stats.verified} · 跳过 ${stats.skipped} · 共 ${total} 条）`,
  };
}

/**
 * 纯函数：批量编号队列状态转换器（无副作用、无 DOM/定时器依赖）。
 */
export function transitionSerialQueue(prevState, event) {
  const prev = prevState || createSerialQueueState();
  const stats = { ...(prev.stats || { verified: 0, skipped: 0, failed: 0, unverified: 0 }) };
  const type = event?.type || "";

  if (type === "RESET") {
    return { state: createSerialQueueState(), logEntry: null, outcome: "reset" };
  }

  if (type === "START") {
    const items = Array.isArray(event.items) ? [...event.items] : [];
    return {
      state: createSerialQueueState({
        active: items.length > 0,
        phase: items.length > 0 ? "transitioning" : "idle",
        kind: event.kind === "text" ? "text" : "url",
        queue: items,
        index: 0,
        batchId: String(event.batchId || ""),
        attemptConsumed: true,
      }),
      logEntry: null,
      outcome: "started",
    };
  }

  if (type === "RESUME") {
    return {
      state: {
        ...prev,
        active: true,
        phase: "transitioning",
        batchId: String(event.batchId || prev.batchId),
        attemptSessionId: "",
        attemptConsumed: true,
        stats,
      },
      logEntry: null,
      outcome: "resumed",
    };
  }

  if (type === "ARMED") {
    return {
      state: {
        ...prev,
        active: true,
        phase: "waiting",
        attemptSessionId: String(event.attemptSessionId || ""),
        attemptIndex: prev.index,
        attemptValue: prev.queue[prev.index] ?? "",
        attemptConsumed: false,
        stats,
      },
      logEntry: null,
      outcome: "armed",
    };
  }

  if (type === "ENCODE_FAIL") {
    return {
      state: {
        ...prev,
        phase: "paused_encode",
        attemptSessionId: "",
        attemptConsumed: true,
        stats,
      },
      logEntry: null,
      outcome: "encode_fail",
    };
  }

  if (type === "ARM_FAIL") {
    return {
      state: {
        ...prev,
        active: false,
        phase: "paused_error",
        batchId: "",
        attemptSessionId: "",
        attemptConsumed: true,
        stats,
      },
      logEntry: null,
      outcome: "arm_fail",
    };
  }

  if (type === "FINISH") {
    return {
      state: {
        ...prev,
        active: false,
        phase: "idle",
        batchId: "",
        attemptSessionId: "",
        attemptConsumed: true,
        stats,
      },
      logEntry: null,
      outcome: "finished",
    };
  }

  if (type === "STOP") {
    return {
      state: {
        ...prev,
        active: false,
        phase: prev.phase === "paused_unverified" ? "paused_unverified" : "idle",
        batchId: "",
        attemptSessionId: "",
        attemptIndex: -1,
        attemptValue: "",
        attemptConsumed: true,
        stats,
      },
      logEntry: null,
      outcome: "stopped",
    };
  }

  if (type === "SKIP") {
    if (!summarizeSerialQueue(prev).canSkip) {
      return { state: prev, logEntry: null, outcome: "ignored" };
    }
    stats.skipped += 1;
    return {
      state: {
        ...prev,
        index: prev.index + 1,
        phase: "transitioning",
        attemptSessionId: "",
        attemptConsumed: true,
        stats,
      },
      logEntry: null,
      outcome: "skipped",
    };
  }

  if (type === "CONFIRM_NEXT") {
    if (prev.active || prev.phase !== "paused_unverified") {
      return { state: prev, logEntry: null, outcome: "ignored" };
    }
    stats.verified += 1;
    stats.unverified = Math.max(0, stats.unverified - 1);
    const nextIndex = prev.index + 1;
    const isFinished = nextIndex >= prev.queue.length;
    return {
      state: {
        ...prev,
        active: false,
        phase: "idle",
        index: nextIndex,
        batchId: isFinished ? "" : prev.batchId,
        attemptSessionId: "",
        attemptIndex: -1,
        attemptValue: "",
        stats,
      },
      logEntry: null,
      outcome: isFinished ? "finished" : "confirmed_next",
    };
  }

  if (type === "RETRY") {
    if (prev.active || (prev.phase !== "paused_unverified" && prev.phase !== "paused_error")) {
      return { state: prev, logEntry: null, outcome: "ignored" };
    }
    if (prev.phase === "paused_unverified" && stats.unverified > 0) {
      stats.unverified -= 1;
    }
    return {
      state: {
        ...prev,
        phase: "idle",
        stats,
      },
      logEntry: null,
      outcome: "retry",
    };
  }

  if (type === "WRITE_RESULT") {
    const res = event.res || {};
    const doneIdx = prev.attemptIndex >= 0 ? prev.attemptIndex : prev.index;
    const val = prev.attemptValue || prev.queue[doneIdx] || "";
    if (res.ok && res.written !== false && res.verified !== false) {
      stats.verified += 1;
      return {
        state: {
          ...prev,
          index: doneIdx + 1,
          phase: "transitioning",
          attemptSessionId: "",
          attemptConsumed: true,
          stats,
        },
        logEntry: { index: doneIdx, value: val, note: `UID ${res.uid || "—"} · 已验证`, badge: "成功", isWarn: false },
        outcome: "verified",
      };
    }
    if (res.written && res.verified === false) {
      stats.unverified += 1;
      return {
        state: {
          ...prev,
          active: false,
          phase: "paused_unverified",
          index: doneIdx,
          batchId: "",
          attemptSessionId: "",
          attemptConsumed: true,
          stats,
        },
        logEntry: { index: doneIdx, value: val, note: `UID ${res.uid || "—"} · 已写入但回读未验证`, badge: "待核对", isWarn: true },
        outcome: "unverified",
      };
    }
    stats.failed += 1;
    return {
      state: {
        ...prev,
        active: false,
        phase: "paused_error",
        index: doneIdx,
        batchId: "",
        attemptSessionId: "",
        attemptConsumed: true,
        stats,
      },
      logEntry: null,
      outcome: "failed",
    };
  }

  return { state: prev, logEntry: null, outcome: "ignored" };
}

export function buildStickerAssetMetaHtml({ cardName = "", tagUid = "", timeText = "", outOfSync = false, cardMissing = false, noPayload = false, needsCheck = false } = {}) {
  const warning = cardMissing ? "原卡已删" : noPayload ? "原卡无内容"
    : needsCheck ? "待核对" : outOfSync ? "待同步" : "";
  const badgeHtml = warning
    ? `<span class="lab-badge is-warn">${warning}</span>`
    : `<span class="lab-badge">已同步</span>`;
  return (
    `<div class="asset-title-line"><strong>${escapeHtml(cardName)}</strong>${badgeHtml}</div>` +
    `<span class="micro-note"><span class="asset-uid">贴纸 UID ${escapeHtml(tagUid)} · </span>${escapeHtml(timeText)}</span>`
  );
}

export const PAYMENT_PROVIDER_CONFIG = {
  paypal:    { label: "PayPal",           handleLabel: "PayPal.Me 用户名",       handlePh: "如：yourname",           amountLabel: "金额（可选）",               fields: ["amount", "currency"] },
  venmo:     { label: "Venmo",            handleLabel: "Venmo 用户名",           handlePh: "如：username",           amountLabel: "金额（可选）",               fields: ["amount", "note"] },
  cashapp:   { label: "Cash App",         handleLabel: "$Cashtag",               handlePh: "如：$cashtag",           amountLabel: "金额（可选）",               fields: ["amount"] },
  revolut:   { label: "Revolut",          handleLabel: "Revtag 用户名",          handlePh: "如：username",           amountLabel: "金额（可选）",               fields: ["amount", "currency", "note"] },
  monzo:     { label: "Monzo",            handleLabel: "Monzo.me 用户名",        handlePh: "如：username",           amountLabel: "金额（可选）",               fields: ["amount", "note"] },
  wise:      { label: "Wise",             handleLabel: "WiseTag 用户名",         handlePh: "如：username",           amountLabel: "",                           fields: [] },
  kofi:      { label: "Ko-fi",            handleLabel: "Ko-fi 用户名",           handlePh: "如：username",           amountLabel: "",                           fields: [] },
  bmc:       { label: "Buy Me a Coffee",  handleLabel: "用户名",                 handlePh: "如：username",           amountLabel: "",                           fields: [] },
  patreon:   { label: "Patreon",          handleLabel: "Patreon 用户名",         handlePh: "如：username",           amountLabel: "",                           fields: [] },
  github:    { label: "GitHub Sponsors",  handleLabel: "GitHub 用户名",          handlePh: "如：octocat",            amountLabel: "",                           fields: [] },
  bitcoin:   { label: "Bitcoin",          handleLabel: "Bitcoin 地址",           handlePh: "bc1q... 或 1.../3...",   amountLabel: "金额 (BTC，可选)",           fields: ["amount", "note"] },
  ethereum:  { label: "Ethereum",         handleLabel: "Ethereum 地址 (0x...)",  handlePh: "0x 开头的 42 位地址",    amountLabel: "金额 (ETH，可选，转 wei)",   fields: ["amount"] },
  lightning: { label: "Lightning",        handleLabel: "闪电地址或 BOLT-11 发票", handlePh: "alice@domain.com / lnbc1...", amountLabel: "",                     fields: [] },
  custom:    { label: "自定义收款链接",    handleLabel: "收款链接",               handlePh: "https://...",            amountLabel: "",                           fields: [] },
};

export function ethToWeiString(ethAmount) {
  const s = String(ethAmount ?? "").trim();
  if (!s) return "";
  if (!/^\d+(?:\.\d+)?$/.test(s)) return null;
  const [intPart, fracPart = ""] = s.split(".");
  if (fracPart.length > 18) return null;
  const wei = BigInt(intPart) * 1000000000000000000n + BigInt(fracPart.padEnd(18, "0"));
  if (wei <= 0n) return "";
  return wei.toString();
}

export function buildPaymentLinkUri(provider, rawHandle, amountOrOpts = "") {
  const p = String(provider || "paypal").trim().toLowerCase();
  const handle = String(rawHandle || "").trim();
  const opts = typeof amountOrOpts === "object" && amountOrOpts !== null
    ? amountOrOpts
    : { amount: amountOrOpts, currency: "", note: "" };
  const rawAmt = String(opts.amount ?? "").trim();
  if (rawAmt && !/^\d+(?:\.\d+)?$/.test(rawAmt)) {
    return { ok: false, uri: "", error: "金额格式无效（请输入非负数字，如 25.50）" };
  }
  const amount = rawAmt;
  const currency = String(opts.currency ?? "").trim().replace(/[^a-zA-Z]/g, "").toUpperCase();
  if (currency && currency.length !== 3) {
    return { ok: false, uri: "", error: "货币代码需为 3 位字母（如 EUR / USD / GBP）" };
  }
  const note = String(opts.note ?? "").trim();
  if (!handle) return { ok: false, uri: "", error: "请输入收款人、钱包地址或链接" };

  const cleanUser = handle.replace(/^[@$]+/, "").replace(/^https?:\/\/[^/]+\//i, "").replace(/^\/+/, "");
  const encUser = encodeURIComponent(cleanUser);
  let uri = "";
  if (p === "paypal") {
    uri = `https://paypal.me/${encUser}${amount ? "/" + encodeURIComponent(amount) + (currency ? currency : "") : ""}`;
  } else if (p === "venmo") {
    const qs = [];
    if (amount || note) qs.push("txn=pay");
    if (amount) qs.push(`amount=${encodeURIComponent(amount)}`);
    if (note) qs.push(`note=${encodeURIComponent(note)}`);
    uri = `https://venmo.com/${encUser}${qs.length ? "?" + qs.join("&") : ""}`;
  } else if (p === "cashapp") {
    uri = `https://cash.app/$${encUser}${amount ? "/" + encodeURIComponent(amount) : ""}`;
  } else if (p === "revolut") {
    const qs = [];
    if (amount) qs.push(`amount=${encodeURIComponent(amount)}`);
    if (currency) qs.push(`currency=${encodeURIComponent(currency)}`);
    if (note) qs.push(`note=${encodeURIComponent(note)}`);
    uri = `https://revolut.me/${encUser}${qs.length ? "?" + qs.join("&") : ""}`;
  } else if (p === "monzo") {
    uri = `https://monzo.me/${encUser}${amount ? "/" + encodeURIComponent(amount) : ""}${note ? "?d=" + encodeURIComponent(note) : ""}`;
  } else if (p === "wise") {
    uri = `https://wise.com/pay/me/${encUser}`;
  } else if (p === "kofi") {
    uri = `https://ko-fi.com/${encUser}`;
  } else if (p === "bmc") {
    uri = `https://buymeacoffee.com/${encUser}`;
  } else if (p === "patreon") {
    uri = `https://patreon.com/${encUser}`;
  } else if (p === "github") {
    uri = `https://github.com/sponsors/${encUser}`;
  } else if (p === "bitcoin") {
    const addr = handle.replace(/^bitcoin:/i, "").trim();
    if (!/^[a-zA-Z0-9]{14,90}$/.test(addr)) return { ok: false, uri: "", error: "Bitcoin 地址格式无效" };
    const qs = [];
    if (amount) qs.push(`amount=${encodeURIComponent(amount)}`);
    if (note) qs.push(`message=${encodeURIComponent(note)}`);
    uri = `bitcoin:${addr}${qs.length ? "?" + qs.join("&") : ""}`;
  } else if (p === "ethereum") {
    const addr = handle.replace(/^ethereum:/i, "").trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) return { ok: false, uri: "", error: "Ethereum 地址需为 0x 开头的 42 位地址" };
    const wei = ethToWeiString(amount);
    if (wei === null) return { ok: false, uri: "", error: "ETH 金额最多支持 18 位小数" };
    uri = `ethereum:${addr}${wei ? "?value=" + wei : ""}`;
  } else if (p === "lightning") {
    const ln = handle.replace(/^lightning:/i, "").trim();
    if (!/^[a-zA-Z0-9@._-]{6,512}$/.test(ln)) return { ok: false, uri: "", error: "Lightning 地址或发票格式无效" };
    uri = `lightning:${ln}`;
  } else {
    if (isUnsafeWebOrActionUrl(handle)) {
      return { ok: false, uri: "", error: "不支持该协议类型的收款链接" };
    }
    const fixed = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(handle) ? handle : `https://${handle}`;
    if (isUnsafeWebOrActionUrl(fixed)) {
      return { ok: false, uri: "", error: "不支持该协议类型的收款链接" };
    }
    uri = fixed;
  }
  return { ok: true, uri, error: "" };
}

const SEARCH_ENGINE_URLS = {
  google: (q) => `https://www.google.com/search?q=${q}`,
  bing: (q) => `https://www.bing.com/search?q=${q}`,
  baidu: (q) => `https://www.baidu.com/s?wd=${q}`,
  duckduckgo: (q) => `https://duckduckgo.com/?q=${q}`,
  wikipedia: (q) => `https://zh.wikipedia.org/wiki/Special:Search?search=${q}`,
  github: (q) => `https://github.com/search?q=${q}`,
  youtube: (q) => `https://www.youtube.com/results?search_query=${q}`,
  x: (q) => `https://x.com/search?q=${q}`,
  reddit: (q) => `https://www.reddit.com/search/?q=${q}`,
  amazon: (q) => `https://www.amazon.com/s?k=${q}`,
  wolfram: (q) => `https://www.wolframalpha.com/input?i=${q}`,
};

export function buildQuickLinkUri(mode, provider, rawValue) {
  const m = mode === "social" ? "social" : "search";
  const p = String(provider || "").trim().toLowerCase();
  const val = String(rawValue || "").trim();
  if (!val) return { ok: false, uri: "", error: m === "search" ? "请输入搜索关键词" : "请输入用户名或视频 ID" };
  if (m === "search") {
    const fn = SEARCH_ENGINE_URLS[p] || SEARCH_ENGINE_URLS.google;
    return { ok: true, uri: fn(encodeURIComponent(val)), error: "" };
  }
  if (/^https?:\/\//i.test(val)) return { ok: true, uri: val, error: "" };
  const clean = val.replace(/^@+/, "");
  const enc = encodeURIComponent(clean);
  if (p === "youtube") return { ok: true, uri: val.startsWith("@") ? `https://www.youtube.com/@${enc}` : `https://www.youtube.com/watch?v=${enc}`, error: "" };
  if (p === "bilibili") {
    if (/^BV[0-9A-Za-z]+$/i.test(clean)) return { ok: true, uri: `https://www.bilibili.com/video/${clean}`, error: "" };
    if (/^\d+$/.test(clean)) return { ok: true, uri: `https://space.bilibili.com/${clean}`, error: "" };
    return { ok: true, uri: `https://search.bilibili.com/all?keyword=${enc}`, error: "" };
  }
  if (p === "vimeo") return { ok: true, uri: `https://vimeo.com/${enc}`, error: "" };
  if (p === "dailymotion") return { ok: true, uri: `https://www.dailymotion.com/video/${enc}`, error: "" };
  if (p === "github") return { ok: true, uri: `https://github.com/${enc}`, error: "" };
  if (p === "x") return { ok: true, uri: `https://x.com/${enc}`, error: "" };
  if (p === "instagram") return { ok: true, uri: `https://www.instagram.com/${enc}`, error: "" };
  if (p === "tiktok") return { ok: true, uri: `https://www.tiktok.com/@${enc}`, error: "" };
  if (p === "telegram") return { ok: true, uri: `https://t.me/${enc}`, error: "" };
  if (p === "linkedin") return { ok: true, uri: `https://www.linkedin.com/in/${enc}`, error: "" };
  return { ok: true, uri: `https://${val}`, error: "" };
}

export function buildIceRecords({ name = "", medical = "", phone = "", note = "" } = {}) {
  const n = String(name || "").trim();
  const med = String(medical || "").trim();
  const tel = String(phone || "").trim();
  const extra = String(note || "").trim();
  if (!n && !med && !tel && !extra) {
    return { ok: false, records: [], summary: "", error: "请至少填写一项紧急信息或联系电话" };
  }
  const lines = ["ICE 紧急联系信息"];
  if (n) lines.push(`姓名：${n}`);
  if (med) lines.push(`医疗：${med}`);
  if (tel) lines.push(`电话：${tel}`);
  if (extra) lines.push(`备注：${extra}`);
  const records = [{ type: "text", value1: lines.join("\n"), value2: "", value3: "", value4: "" }];
  const cleanTel = tel.replace(/[^0-9+*#]/g, "");
  if (cleanTel) {
    records.push({ type: "tel", value1: cleanTel, value2: "", value3: "", value4: "" });
  }
  const summary = [n, med, tel].filter(Boolean).join(" · ") || extra;
  return { ok: true, records, summary, error: "" };
}

export function buildFilamentTagPayload({
  material = "PLA",
  name = "",
  brand = "",
  color = "",
  nozzleMin = "",
  nozzleMax = "",
  bedMin = "",
  bedMax = "",
  diameter = "",
  density = "",
  weight = "",
} = {}) {
  const mat = String(material || "PLA").trim().toUpperCase() || "PLA";
  const matName = String(name || "").trim();
  const brandName = String(brand || "").trim();
  const cleanHex = String(color || "").trim().replace(/^#/, "").toUpperCase();
  if (cleanHex && !/^[0-9A-F]{6}$/.test(cleanHex)) {
    return { ok: false, text: "", summary: "", error: "颜色需为 6 位十六进制（如 FF8800）" };
  }
  const toNum = (v) => {
    const s = String(v ?? "").trim();
    if (!s) return null;
    const num = Number(s);
    return Number.isFinite(num) ? num : null;
  };
  const nMin = toNum(nozzleMin);
  const nMax = toNum(nozzleMax);
  const bMin = toNum(bedMin);
  const bMax = toNum(bedMax);
  const dia = toNum(diameter);
  const den = toNum(density);
  const wt = toNum(weight);

  const head = [brandName, matName || mat].filter(Boolean).join(" ");
  const parts = [`3D 耗材 · ${head}`];
  if (matName && !matName.toUpperCase().includes(mat)) parts.push(`类型 ${mat}`);
  if (cleanHex) parts.push(`颜色 #${cleanHex}`);
  if (nMin !== null || nMax !== null) parts.push(`喷嘴 ${nMin ?? "?"}-${nMax ?? "?"}°C`);
  if (bMin !== null || bMax !== null) parts.push(`热床 ${bMin ?? "?"}-${bMax ?? "?"}°C`);
  const spec = [
    dia !== null ? `${dia}mm` : "",
    den !== null ? `${den}g/cm³` : "",
    wt !== null ? `${wt}g` : "",
  ].filter(Boolean).join(" · ");
  if (spec) parts.push(spec);

  const text = parts.join(" | ");
  const tempPart = nMin !== null || nMax !== null ? `${nMin ?? "?"}-${nMax ?? "?"}°C` : "";
  const summary = [brandName, matName || mat, cleanHex ? `#${cleanHex}` : "", tempPart].filter(Boolean).join(" · ");
  return { ok: true, text, summary, error: "" };
}

export function parseCsvBatchLines(csvText, maxItems = SERIAL_MAX_ITEMS) {
  const clean = String(csvText || "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') { cell += '"'; i += 1; }
      else if (ch === '"') inQuotes = false;
      else cell += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && clean[i + 1] === "\n") i += 1;
      row.push(cell.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell.trim());
  if (row.some(Boolean)) rows.push(row);

  const HEADER_TOKENS = new Set(["value", "url", "uri", "text", "payload", "content", "内容", "链接", "条目"]);
  const extracted = [];
  rows.forEach((cols, idx) => {
    const first = cols.find((c) => Boolean(c)) || "";
    if (!first) return;
    if (idx === 0 && HEADER_TOKENS.has(first.toLowerCase())) return;
    extracted.push(/^'[=+\-@\t\r]/.test(first) ? first.slice(1) : first);
  });
  const cap = Math.max(1, Number(maxItems) || SERIAL_MAX_ITEMS);
  return {
    items: extracted.slice(0, cap),
    totalFound: extracted.length,
    truncated: extracted.length > cap,
  };
}

export function serializeCsvBatchLines(items) {
  const arr = Array.isArray(items) ? items : [];
  const escapeCell = (raw) => {
    const base = String(raw ?? "");
    const safe = /^[=+\-@\t\r]/.test(base) ? `'${base}` : base;
    if (/[",\r\n]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`;
    return safe;
  };
  return ["value", ...arr.map(escapeCell)].join("\r\n");
}

export { simpleHash, normalizeUid, fmtShortTime };

export const APP_LAUNCH_PRESETS = Object.freeze({
  alipay_scan: Object.freeze({ name: "支付宝扫一扫", uri: "alipays://platformapi/startapp?saId=10000007", pkg: "com.eg.android.AlipayGphone", theme: "alipay" }),
  alipay_pay:  Object.freeze({ name: "支付宝付款码", uri: "alipays://platformapi/startapp?saId=20000056", pkg: "com.eg.android.AlipayGphone", theme: "alipay" }),
  alipay_bus:  Object.freeze({ name: "支付宝乘车码", uri: "alipays://platformapi/startapp?saId=200011235", pkg: "com.eg.android.AlipayGphone", theme: "alipay" }),
  alipay_recv: Object.freeze({ name: "支付宝收款码", uri: "alipays://platformapi/startapp?saId=20000123", pkg: "com.eg.android.AlipayGphone", theme: "alipay" }),
  wechat_scan: Object.freeze({ name: "微信扫一扫",   uri: "weixin://scanqrcode", pkg: "com.tencent.mm", theme: "wechat" }),
});

export const AUTO_STEP_TYPES = Object.freeze([
  Object.freeze({ value: "volume_media", label: "媒体音量 (%)", ph: "0 - 100，如 30" }),
  Object.freeze({ value: "ringer_mode", label: "铃声模式", ph: "normal / vibrate / silent" }),
  Object.freeze({ value: "open_app", label: "启动应用 (包名)", ph: "如 com.netease.cloudmusic" }),
  Object.freeze({ value: "open_url", label: "打开链接 / 深链", ph: "https:// 或应用 Scheme" }),
  Object.freeze({ value: "copy_text", label: "复制文本", ph: "要复制到剪贴板的文本" }),
  Object.freeze({ value: "toast", label: "弹出提示", ph: "提示文案，如：已开启睡前模式" }),
  Object.freeze({ value: "delay", label: "延时等待 (秒)", ph: "0.2 - 10，如 1.5" }),
  Object.freeze({ value: "broadcast", label: "发送广播 Action", ph: "Tasker/MacroDroid 广播 Action" }),
]);

export const AUTO_PRESETS = Object.freeze({
  bedtime: Object.freeze({
    name: "睡前模式",
    steps: [
      { type: "volume_media", value1: "15", value2: "" },
      { type: "ringer_mode", value1: "vibrate", value2: "" },
      { type: "toast", value1: "已切换睡前震动与低音量", value2: "" },
    ],
  }),
  car: Object.freeze({
    name: "车载模式",
    steps: [
      { type: "volume_media", value1: "80", value2: "" },
      { type: "ringer_mode", value1: "normal", value2: "" },
      { type: "open_app", value1: "com.autonavi.minimap", value2: "" },
    ],
  }),
  work: Object.freeze({
    name: "静音办公",
    steps: [
      { type: "ringer_mode", value1: "vibrate", value2: "" },
      { type: "volume_media", value1: "0", value2: "" },
      { type: "toast", value1: "已开启办公静音", value2: "" },
    ],
  }),
});

export function summarizeAutoSteps(steps = []) {
  const valid = Array.isArray(steps) ? steps : [];
  const stepLabels = valid.map((s) => {
    const m = AUTO_STEP_TYPES.find((t) => t.value === s?.type);
    return m ? m.label.split(" ")[0] : String(s?.type || "动作");
  });
  return `${valid.length} 步自动化 · ${stepLabels.slice(0, 3).join(" → ")}`;
}

export function buildCommCardUri({ mode = "tel", phone = "", body = "" } = {}) {
  const rawPhone = String(phone || "").trim();
  if (!rawPhone) {
    return { ok: false, uri: "", cleanPhone: "", error: "请输入联系电话" };
  }
  if (!/^\+?[0-9*# ,;\-]{3,28}$/.test(rawPhone)) {
    return { ok: false, uri: "", cleanPhone: "", error: "联系电话格式无效（仅支持数字、+、*、#、逗号与短横线）" };
  }
  const cleanPhone = rawPhone.replace(/[ -]/g, "");
  const cleanBody = String(body || "").trim();
  const encodedPhone = cleanPhone.replace(/#/g, "%23");
  const uri = mode === "sms"
    ? `sms:${encodedPhone}${cleanBody ? `?body=${encodeURIComponent(cleanBody)}` : ""}`
    : `tel:${encodedPhone}`;
  return { ok: true, uri, cleanPhone, error: "" };
}

export function parseCommCardUri(rawUri) {
  const trimmed = String(rawUri || "").trim();
  if (!trimmed) return null;
  const colon = trimmed.indexOf(":");
  if (colon <= 0) return null;
  const scheme = trimmed.slice(0, colon).toLowerCase();
  const ssp = trimmed.slice(colon + 1);
  const safeDecode = (s) => {
    try { return decodeURIComponent(String(s || "")); } catch { return String(s || ""); }
  };
  if (scheme === "tel") {
    const num = safeDecode(ssp.split(/[?#]/)[0]).trim();
    if (!num) return null;
    return { mode: "tel", phone: num, body: "" };
  }
  if (scheme === "sms" || scheme === "smsto") {
    const noFrag = ssp.split("#")[0];
    const qIdx = noFrag.indexOf("?");
    const semiIdx = qIdx < 0 ? noFrag.toLowerCase().indexOf(";body=") : -1;
    let rawNum = noFrag;
    let rawBody = "";
    if (qIdx >= 0) {
      rawNum = noFrag.slice(0, qIdx);
      const query = noFrag.slice(qIdx + 1);
      for (const pair of query.split(/[&;]/)) {
        const eq = pair.indexOf("=");
        if (eq > 0 && pair.slice(0, eq).toLowerCase() === "body") {
          rawBody = pair.slice(eq + 1);
          break;
        }
      }
    } else if (semiIdx >= 0) {
      rawNum = noFrag.slice(0, semiIdx);
      rawBody = noFrag.slice(semiIdx + 6);
    } else if (scheme === "smsto" && noFrag.includes(":")) {
      const bc = noFrag.indexOf(":");
      rawNum = noFrag.slice(0, bc);
      rawBody = noFrag.slice(bc + 1);
    }
    const phone = safeDecode(rawNum).trim();
    const body = safeDecode(rawBody);
    if (!phone && !body) return null;
    return { mode: "sms", phone, body };
  }
  return null;
}

export const SCENE_INPUT_IDS = Object.freeze([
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
]);
