/**
 * pro_tools.mjs — NFCVault X v3.0.0 专业 NFC 工具套件与 8 项高频场景模板
 */

import { bridge, hwState, registerVaultEvents } from "./nfc.mjs";
import { escapeHtml, logError } from "./storage.mjs";

const ASSET_TRACK_KEY = "nfcvault-sticker-assets-v1";
const UID_AUTO_KEY = "nfcvault-uid-automation-v1";
const SCENE_EXPANDED_KEY = "nfcvault-scene-expanded";

const TOOL_TITLES = {
  "music-tpl": "影音链接",
  "app-launch": "App 快捷启动",
  "car-nav": "车载导航贴纸",
  "bt-oob": "蓝牙配对",
  "vcard-wifi": "HCE 临时广播",
  "move-car": "电话 / 短信",
  "smart-home": "智能家居 / 快捷指令",
  "multi-ndef": "多记录复合卡",
  "ntag-pwd": "NTAG 密码保护",
  lock: "永久只读锁定",
  assets: "已写贴纸资产",
  m1: "M1 卡工具",
  "uid-auto": "UID 触发规则",
  checkup: "标签体检与探测",
  "batch-serial": "批量编号写入",
  "auto-task": "组合自动化任务",
  "root-status": "Root 与射频状态",
  "geek-hce": "HCE 抓包与自定义 APDU",
  "erase-tag": "擦除与格式化标签",
  "pay-link": "付款链接",
  "quick-link": "搜索 / 社媒",
  "ice-card": "紧急信息",
  "print-tag": "3D 打印耗材",
  "geek-ntag": "NTAG 底层内存页",
  "geek-apdu": "Raw APDU / NfcA 调试",
};

const CLEARABLE_TOOLS = new Set([
  "music-tpl",
  "app-launch",
  "car-nav",
  "bt-oob",
  "vcard-wifi",
  "move-car",
  "smart-home",
  "multi-ndef",
  "ntag-pwd",
  "m1",
  "uid-auto",
  "batch-serial",
  "auto-task",
  "pay-link",
  "quick-link",
  "ice-card",
  "print-tag",
]);

const APP_LAUNCH_PRESETS = {
  alipay_scan: { name: "支付宝扫一扫", uri: "alipays://platformapi/startapp?saId=10000007", pkg: "com.eg.android.AlipayGphone", theme: "alipay" },
  alipay_pay:  { name: "支付宝付款码", uri: "alipays://platformapi/startapp?saId=20000056", pkg: "com.eg.android.AlipayGphone", theme: "alipay" },
  alipay_bus:  { name: "支付宝乘车码", uri: "alipays://platformapi/startapp?saId=200011235", pkg: "com.eg.android.AlipayGphone", theme: "alipay" },
  alipay_recv: { name: "支付宝收款码", uri: "alipays://platformapi/startapp?saId=20000123", pkg: "com.eg.android.AlipayGphone", theme: "alipay" },
  wechat_scan: { name: "微信扫一扫",   uri: "weixin://scanqrcode", pkg: "com.tencent.mm", theme: "wechat" },
};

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
    return {
      state: {
        ...prev,
        phase: "idle",
        index: prev.index + 1,
        stats,
      },
      logEntry: null,
      outcome: "confirmed_next",
    };
  }

  if (type === "RETRY") {
    if (prev.active || (prev.phase !== "paused_unverified" && prev.phase !== "paused_error")) {
      return { state: prev, logEntry: null, outcome: "ignored" };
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

export function buildStickerAssetMetaHtml({ cardName = "", tagUid = "", timeText = "", outOfSync = false, cardMissing = false } = {}) {
  const badgeHtml = cardMissing
    ? `<span class="lab-badge is-warn">原卡已删</span>`
    : outOfSync
      ? `<span class="lab-badge is-warn">待同步</span>`
      : `<span class="lab-badge">已同步</span>`;
  return (
    `<div class="asset-title-line"><strong>${escapeHtml(cardName)}</strong>${badgeHtml}</div>` +
    `<span class="micro-note">贴纸 UID ${escapeHtml(tagUid)} · ${escapeHtml(timeText)}</span>`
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
  const amount = rawAmt ? rawAmt.replace(/[^0-9.]/g, "") : "";
  if (rawAmt && !/^\d+(?:\.\d+)?$/.test(amount)) {
    return { ok: false, uri: "", error: "金额格式无效（请输入数字，如 25.50）" };
  }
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
    const fixed = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(handle) ? handle : `https://${handle}`;
    if (/^(javascript|data|vbscript|file):/i.test(fixed)) {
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
    extracted.push(first);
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
    const s = String(raw ?? "");
    if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  return ["value", ...arr.map(escapeCell)].join("\r\n");
}

export function createProToolsController(ctx) {
  const {
    el,
    rootEl,
    showToast,
    confirmTask,
    getCards,
    commitCards,
    renderWallet,
    renderWriteSources,
    openDetail,
    onFillTransitToForm,
    selectWriteWithCard,
    syncSticker,
    triggerCardLocalById,
    stopLabTools,
    clearLabTemplateForm,
    clearLabInspectResult,
    shouldRememberTemplateDraft,
    emitHaptic,
    syncBackInterceptor,
    syncPageScrollLock,
    onInlineFormMutated,
    dismissTask,
    onOpenRootStatus,
    stopWriteAndScanBeforeTools,
  } = ctx;

  let activeProTool = "";
  let activeProSessionId = "";
  let proSessionSeq = 0;
  let serialActive = false;
  let toolSheetOpen = false;
  let currentToolKey = "";
  let editingMultiCardId = "";
  let navAppKey = "amap_web";
  let moveModeKey = "tel";
  let homeModeKey = "shortcut";
  let appPresetKey = "";
  let lastM1DumpB64 = "";
  let lastM1Uid = "";
  let lastM1Meta = null;
  let lastNtagPages = [];
  let lastNtagDumpB64 = "";
  let lastNtagUid = "";
  let qlModeKey = "search";
  let multiRecords = [
    { type: "url", value1: "", value2: "", value3: "", value4: "" },
  ];
  let apduLogs = [];
  let customApduRules = [];
  let customHceAids = [];
  let stickerAssets = loadJson(ASSET_TRACK_KEY, {});
  let uidAutoRules = loadJson(UID_AUTO_KEY, []);

  const transitViews = {
    rt: { data: null, revealed: false, logsExpanded: false },
  };

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (raw) return JSON.parse(raw);
    } catch (err) {
      console.warn("[NFCVault:pro.loadJson]", key, err);
    }
    return fallback;
  }

  function saveJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
      logError("pro.saveJson", err);
    }
  }

  function setStatus(id, text, state = "") {
    const node = el(id);
    if (!node) return;
    node.hidden = !text;
    node.textContent = text || "";
    node.classList.toggle("is-error", state === "error");
    node.classList.toggle("is-ok", state === "ok");
  }

  function stopProTools(silent = false) {
    if (serialActive) stopBatchSerial(true);
    const prev = activeProTool;
    activeProTool = "";
    activeProSessionId = "";
    if (prev) {
      try { bridge?.stopProTool?.(); } catch (err) { logError("pro.stop", err); }
    }
    syncProButtons();
    if (!silent && prev) showToast("已停止当前 NFC 工具", false);
  }

  function armProTool(toolName, params, statusElId, promptText) {
    if (activeProTool === toolName) {
      stopProTools(true);
      if (statusElId) setStatus(statusElId, "");
      return;
    }
    if (!hwState.nfcEnabled) return showToast("请先开启系统 NFC", true);
    stopWriteAndScanBeforeTools?.();
    stopLabTools?.(true);
    stopProTools(true);
    const sid = `pro_${++proSessionSeq}_${Date.now().toString(36)}`;
    const payload = { ...(params || {}), __proSessionId: sid };
    const ok = bridge?.startProTool?.(toolName, JSON.stringify(payload));
    if (!ok) {
      showToast("无法启动 NFC 工具，请检查系统 NFC", true);
      return;
    }
    activeProTool = toolName;
    activeProSessionId = sid;
    syncProButtons();
    if (statusElId) setStatus(statusElId, promptText, "ok");
    emitHaptic?.(false);
  }

  function syncProButtons() {
    const map = [
      ["ntag-pwd-set-btn", "ntag_set_pwd", "设置保护", "取消等待"],
      ["ntag-pwd-verify-btn", "ntag_verify_pwd", "验证密码", "取消等待"],
      ["ntag-pwd-clear-btn", "ntag_clear_pwd", "解除保护", "取消等待"],
      ["ntag-dump-btn", "ntag_dump", "读取全部页", "停止读取"],
      ["ntag-write-page-btn", "ntag_write_page", "写入该页", "取消写入"],
      ["ntag-write-bin-btn", "ntag_write_dump", "安全回写用户页", "取消回写"],
      ["m1-read-btn", "m1_read", "读取 M1 扇区", "取消读取"],
      ["m1-cuid-btn", "m1_write_cuid", "写入 CUID 0块", "取消写入"],
      ["m1-write-dump-btn", "m1_write_dump", "回写整卡", "取消写入"],
      ["apdu-run-btn", "raw_apdu", "贴卡执行脚本", "取消执行"],
      ["checkup-run-btn", "tag_checkup", "贴卡体检", "取消体检"],
      ["uid-auto-listen-btn", "uid_auto", "开启 UID 自动化监听", "停止 UID 监听"],
    ];
    for (const [id, mode, idleText, activeText] of map) {
      const btn = el(id);
      if (!btn) continue;
      const on = activeProTool === mode;
      btn.textContent = on ? activeText : idleText;
      btn.classList.toggle("is-scanning", on);
    }
  }

  function makeCardShell({ name, kind = "url", summary, payloadText, ndefBase64 = "", uid = "", sak = "", atqa = "", ats = "", aarPkg = "", btMac = "", btName = "", multiRecords: recs = null, theme = "glacier" }) {
    return {
      id: "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name,
      kind,
      summary: summary || payloadText || name,
      payloadText: payloadText || "",
      wifiPass: "",
      ndefBase64,
      uid,
      sak,
      atqa,
      ats,
      aarPkg,
      btMac,
      btName,
      ...(Array.isArray(recs) ? { multiRecords: recs } : {}),
      theme,
      pattern: rootEl.dataset.defaultCardPattern || "none",
      bgImage: "",
      bgStyle: null,
      hideInfo: false,
      useCount: 0,
      lastUsedAt: 0,
      pinned: false,
      createdAt: Date.now(),
    };
  }

  function clearToolPaneInputs(toolKey) {
    if (toolKey === "music-tpl" || toolKey === "vcard-wifi") {
      clearLabTemplateForm?.(toolKey);
      return;
    }
    if (toolKey === "app-launch") {
      appPresetKey = "";
      if (el("tpl-app-presets")) {
        for (const b of el("tpl-app-presets").querySelectorAll("button[data-app-preset]")) {
          b.classList.remove("is-active");
        }
      }
      if (el("tpl-app-uri")) el("tpl-app-uri").value = "";
      if (el("tpl-app-pkg")) el("tpl-app-pkg").value = "";
      return;
    }
    if (toolKey === "car-nav") {
      if (el("tpl-nav-dest")) el("tpl-nav-dest").value = "";
      if (el("tpl-nav-coords")) el("tpl-nav-coords").value = "";
      return;
    }
    if (toolKey === "bt-oob") {
      if (el("tpl-bt-mac")) el("tpl-bt-mac").value = "";
      if (el("tpl-bt-devname")) el("tpl-bt-devname").value = "";
      return;
    }
    if (toolKey === "move-car") {
      if (el("tpl-move-phone")) el("tpl-move-phone").value = "";
      if (el("tpl-move-body")) el("tpl-move-body").value = "";
      return;
    }
    if (toolKey === "smart-home") {
      if (el("tpl-home-sc-name")) el("tpl-home-sc-name").value = "";
      if (el("tpl-home-wh-url")) el("tpl-home-wh-url").value = "";
      return;
    }
    if (toolKey === "multi-ndef") {
      if (el("multi-card-name")) el("multi-card-name").value = "";
      if (el("multi-aar-pkg")) el("multi-aar-pkg").value = "";
      multiRecords = [{ type: "url", value1: "", value2: "", value3: "", value4: "" }];
      renderMultiRecords();
      return;
    }
    if (toolKey === "ntag-pwd") {
      if (el("ntag-pwd-new")) el("ntag-pwd-new").value = "";
      if (el("ntag-pwd-cur")) el("ntag-pwd-cur").value = "";
      if (el("ntag-pwd-protect-read")) el("ntag-pwd-protect-read").checked = false;
      setStatus("ntag-pwd-status", "");
      return;
    }
    if (toolKey === "m1") {
      if (el("m1-extra-keys")) el("m1-extra-keys").value = "";
      if (el("m1-cuid-input")) el("m1-cuid-input").value = "";
      if (el("m1-write-b0")) el("m1-write-b0").checked = false;
      lastM1DumpB64 = "";
      lastM1Uid = "";
      lastM1Meta = null;
      if (el("m1-export-mfd")) el("m1-export-mfd").disabled = true;
      if (el("m1-write-dump-btn")) el("m1-write-dump-btn").disabled = true;
      if (el("m1-dump-wrap")) el("m1-dump-wrap").hidden = true;
      if (el("m1-dump-view")) el("m1-dump-view").textContent = "";
      setStatus("m1-status", "");
      return;
    }
    if (toolKey === "batch-serial") {
      resetSerialQueueState();
      if (el("serial-template")) el("serial-template").value = "";
      if (el("serial-lines")) el("serial-lines").value = "";
      if (el("serial-log")) el("serial-log").replaceChildren();
      setStatus("serial-status", "");
      return;
    }
    if (toolKey === "auto-task") {
      autoSteps = [{ type: "volume_media", value1: "50", value2: "" }];
      renderAutoSteps();
      return;
    }
    if (toolKey === "pay-link") {
      for (const id of ["tpl-pay-handle", "tpl-pay-amount", "tpl-pay-currency", "tpl-pay-note"]) {
        if (el(id)) el(id).value = "";
      }
      updatePayLinkPreview();
      return;
    }
    if (toolKey === "quick-link") {
      if (el("tpl-ql-query")) el("tpl-ql-query").value = "";
      if (el("tpl-ql-handle")) el("tpl-ql-handle").value = "";
      updateQuickLinkPreview();
      return;
    }
    if (toolKey === "ice-card") {
      for (const id of ["tpl-ice-name", "tpl-ice-medical", "tpl-ice-phone", "tpl-ice-note"]) {
        if (el(id)) el(id).value = "";
      }
      return;
    }
    if (toolKey === "print-tag") {
      for (const id of ["tpl-3d-name", "tpl-3d-brand", "tpl-3d-color", "tpl-3d-nozzle-min", "tpl-3d-nozzle-max", "tpl-3d-bed-min", "tpl-3d-bed-max", "tpl-3d-dia", "tpl-3d-density", "tpl-3d-weight"]) {
        if (el(id)) el(id).value = "";
      }
      updatePrintTagPreview();
      return;
    }
    if (toolKey === "uid-auto") {
      if (el("uid-auto-uid")) el("uid-auto-uid").value = "";
      if (el("uid-auto-label")) el("uid-auto-label").value = "";
      if (el("uid-auto-value")) el("uid-auto-value").value = "";
      setStatus("uid-auto-status", "");
    }
  }

  function saveGeneratedCard(card, goWrite, sourceToolKey = "") {
    if (!card) return;
    if (card.kind !== "uid" && !String(card.ndefBase64 || "").trim()) {
      showToast("NDEF 编码失败，已阻止保存空白卡片", true);
      return;
    }
    const ok = commitCards((draft) => {
      draft.unshift(card);
      return draft;
    });
    if (!ok) return;
    renderWallet();
    renderWriteSources();
    if (sourceToolKey && !shouldRememberTemplateDraft?.()) {
      clearToolPaneInputs(sourceToolKey);
    }
    closeToolSheet();
    if (goWrite) {
      openDetail?.(null);
      selectWriteWithCard(card.id);
      showToast(`已创建「${card.name}」，将贴纸贴近背面即可写入`, false);
    } else {
      showToast(`已将「${card.name}」存入卡包`, false);
    }
  }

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

  function openToolSheet(toolKey) {
    if (!toolKey) return;
    dismissTask?.();
    stopWriteAndScanBeforeTools?.();
    if (toolSheetOpen && currentToolKey && currentToolKey !== toolKey) {
      stopLabTools?.(true);
      stopProTools(true);
    }
    currentToolKey = toolKey;
    toolSheetOpen = true;
    const titleEl = el("tool-sheet-title");
    if (titleEl) titleEl.textContent = TOOL_TITLES[toolKey] || "NFC 工具";

    const clearBtn = el("tool-sheet-clear");
    if (clearBtn) clearBtn.hidden = !CLEARABLE_TOOLS.has(toolKey);

    for (const pane of document.querySelectorAll(".tool-pane")) {
      pane.hidden = pane.dataset.toolPane !== toolKey;
    }

    if (toolKey === "assets") renderStickerAssets();
    if (toolKey === "multi-ndef") renderMultiRecords();
    if (toolKey === "uid-auto") renderUidAutoRules();
    if (toolKey === "geek-hce") refreshHceDebugUi();
    if (toolKey === "root-status") onOpenRootStatus?.();

    el("tool-backdrop")?.classList.add("is-open");
    el("tool-backdrop")?.setAttribute("aria-hidden", "false");
    el("tool-sheet")?.classList.add("is-open");
    el("tool-sheet")?.setAttribute("aria-hidden", "false");
    if (el("tool-sheet")) el("tool-sheet").scrollTop = 0;
    emitHaptic?.(false);
    syncBackInterceptor?.();
    syncPageScrollLock?.();
  }

  function closeToolSheet() {
    if (!toolSheetOpen) return;
    dismissTask?.();
    const prevTool = currentToolKey;
    toolSheetOpen = false;
    currentToolKey = "";
    editingMultiCardId = "";
    if (el("multi-save-btn")) el("multi-save-btn").textContent = "存入卡包";
    if (el("multi-write-btn")) el("multi-write-btn").textContent = "创建并写入贴纸";
    stopLabTools?.(true);
    stopProTools(true);
    if (prevTool === "checkup") { clearLabInspectResult?.(); clearCheckupResult(); }
    el("tool-backdrop")?.classList.remove("is-open");
    el("tool-backdrop")?.setAttribute("aria-hidden", "true");
    el("tool-sheet")?.classList.remove("is-open");
    el("tool-sheet")?.setAttribute("aria-hidden", "true");
    syncBackInterceptor?.();
    syncPageScrollLock?.();
  }

  function openMultiEditorForCard(card) {
    if (!card) return;
    editingMultiCardId = card.id;
    multiRecords = Array.isArray(card.multiRecords) && card.multiRecords.length > 0
      ? card.multiRecords.map((r) => ({ type: r.type || "url", value1: r.value1 || "", value2: r.value2 || "", value3: r.value3 || "", value4: r.value4 || "" }))
      : [{ type: "url", value1: card.payloadText || "", value2: "", value3: "", value4: "" }];
    if (el("multi-card-name")) el("multi-card-name").value = card.name || "";
    if (el("multi-aar-pkg")) el("multi-aar-pkg").value = card.aarPkg || "";
    openToolSheet("multi-ndef");
    if (el("tool-sheet-title")) el("tool-sheet-title").textContent = "编辑多记录复合卡";
    if (el("multi-save-btn")) el("multi-save-btn").textContent = "保存修改";
    if (el("multi-write-btn")) el("multi-write-btn").textContent = "保存并写入贴纸";
  }

  el("tool-backdrop")?.addEventListener("click", closeToolSheet);
  el("tool-sheet-close")?.addEventListener("click", closeToolSheet);
  el("tool-sheet-clear")?.addEventListener("click", () => {
    if (!currentToolKey) return;
    clearToolPaneInputs(currentToolKey);
    emitHaptic?.(false);
    showToast("已清空当前表单", false);
  });

  document.addEventListener("click", (e) => {
    const trigger = e.target.closest("[data-open-tool]");
    if (!trigger) return;
    const toolKey = trigger.dataset.openTool;
    if (toolKey) openToolSheet(toolKey);
  });

  function switchAdvTab(target) {
    stopLabTools?.(true);
    stopProTools(true);
    if (target !== "query") {
      clearTransitQueryUi();
      clearLabInspectResult?.();
    }
    if (target === "geek") refreshHceDebugUi();
    if (target && target !== "query") {
      requestAnimationFrame(() => {
        const heading = document.querySelector(`#detail-3 [data-tool-group="${target}"]`);
        const head = document.querySelector("#settings-sheet .sheet-head");
        if (!heading || !head || heading.closest("[hidden]")) return;
        heading.style.scrollMarginTop = Math.ceil(head.getBoundingClientRect().height + 32) + "px";
        heading.scrollIntoView({ block: "start", behavior: "auto" });
      });
    }
  }

  function paintTransitView(prefix) {
    const state = transitViews[prefix];
    const res = state?.data;
    if (!res) return;
    const revealed = Boolean(state.revealed);

    const nameEl = el(`${prefix}-name`);
    const noEl = el(`${prefix}-no`);
    const balEl = el(`${prefix}-balance`);
    const noteEl = el(`${prefix}-balance-note`);
    const uidEl = el(`${prefix}-uid`);
    const expEl = el(`${prefix}-exp`);
    const eyeBtn = el(`${prefix}-eye-btn`);

    if (nameEl) nameEl.textContent = res.cardName || "ISO-DEP 智能卡";
    if (noEl) {
      const maskedNo = res.cardNumberMasked || res.cardNumber || "—";
      const fullNo = res.cardNumberFull || maskedNo;
      noEl.textContent = revealed ? fullNo : maskedNo;
    }
    if (balEl && noteEl) {
      if (res.hasOfflineBalance && res.balance) {
        balEl.hidden = false;
        balEl.textContent = res.balance;
        noteEl.textContent = res.balanceNote || "";
        noteEl.hidden = !res.balanceNote;
      } else {
        balEl.hidden = true;
        noteEl.textContent = res.balanceNote || "未开通脱机电子现金 · 主账户余额仅存银行端，NFC 无法离线读取";
        noteEl.hidden = false;
      }
    }
    if (uidEl) uidEl.textContent = revealed ? (res.uid || "—") : (res.uidMasked || res.uid || "—");
    if (expEl) expEl.textContent = revealed ? (res.expiry || "—") : (res.expiryMasked || res.expiry || "—");
    if (eyeBtn) {
      eyeBtn.setAttribute("aria-pressed", String(revealed));
      eyeBtn.setAttribute("aria-label", revealed ? "隐藏完整卡号与隐私信息" : "显示完整卡号与隐私信息");
      const iconOff = eyeBtn.querySelector(".eye-icon-off");
      const iconOn = eyeBtn.querySelector(".eye-icon-on");
      if (iconOff) iconOff.toggleAttribute("hidden", revealed);
      if (iconOn) iconOn.toggleAttribute("hidden", !revealed);
    }
  }

  function renderTransitLogsInto(prefix, logsId, logs) {
    const logsEl = el(logsId);
    if (!logsEl) return;
    logsEl.replaceChildren();
    const arr = Array.isArray(logs) ? logs : [];
    if (arr.length === 0) {
      const empty = document.createElement("p");
      empty.className = "micro-note";
      empty.textContent = "该卡片未公开或暂无最近脱机刷卡流水记录";
      logsEl.append(empty);
      return;
    }
    const state = transitViews[prefix];
    const expanded = Boolean(state?.logsExpanded);
    const visible = expanded ? arr : arr.slice(0, 3);
    for (const log of visible) {
      const row = document.createElement("div");
      row.className = "transit-log-row";
      row.innerHTML =
        `<div><strong>${escapeHtml(log.type)}</strong><span class="micro-note">${escapeHtml(log.time)}</span></div>` +
        `<strong class="${log.isTopUp ? "amt-in" : "amt-out"}">${escapeHtml(log.amount)}</strong>`;
      logsEl.append(row);
    }
    if (arr.length > 3) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "transit-logs-toggle";
      toggle.textContent = expanded ? "收起流水 ▴" : `展开全部 ${arr.length} 条流水 ▾`;
      toggle.addEventListener("click", () => {
        if (state) state.logsExpanded = !state.logsExpanded;
        emitHaptic?.(false);
        renderTransitLogsInto(prefix, logsId, arr);
      });
      logsEl.append(toggle);
    }
  }

  function bindTransitPrivacyControls(prefix) {
    el(`${prefix}-eye-btn`)?.addEventListener("click", () => {
      const state = transitViews[prefix];
      if (!state?.data) return;
      state.revealed = !state.revealed;
      emitHaptic?.(false);
      paintTransitView(prefix);
    });

    el(`${prefix}-no`)?.addEventListener("click", () => {
      const state = transitViews[prefix];
      if (!state?.data || !state.data.hasCardNumber) return;
      if (!state.revealed) {
        state.revealed = true;
        emitHaptic?.(false);
        paintTransitView(prefix);
        return;
      }
      const digits = String(state.data.cardNumberFull || "").replace(/\s+/g, "");
      if (digits) {
        bridge?.copyText?.(digits);
        showToast("已复制完整卡号", false);
      }
    });
  }

  bindTransitPrivacyControls("rt");

  function buildTransitCardName(res) {
    if (!res) return "智能卡";
    let base = String(res.cardName || "").trim();
    base = base.split(" · ")[0].replace(/\s*\((?:PBOC|T-Union|EMV)\)\s*/gi, "").trim();
    if (!base) base = res.cardKind === "bank" ? "银行卡" : "交通卡";
    const num = String(res.cardNumberMasked || res.cardNumber || "").replace(/\s+/g, "");
    const tailMatch = num.match(/(\d{4})$/);
    if (tailMatch) return `${base} (${tailMatch[1]})`.slice(0, 32);
    return base.slice(0, 32);
  }

  function renderReadTransitCard(res) {
    const box = el("read-transit-card");
    if (!box) return;
    const fillBtn = el("rt-fill-form");
    if (!res || !res.ok) {
      transitViews.rt.data = null;
      transitViews.rt.revealed = false;
      transitViews.rt.logsExpanded = false;
      box.hidden = true;
      if (fillBtn) fillBtn.hidden = true;
      return;
    }
    transitViews.rt.data = res;
    transitViews.rt.revealed = false;
    transitViews.rt.logsExpanded = false;
    box.hidden = false;
    paintTransitView("rt");
    renderTransitLogsInto("rt", "rt-logs", res.logs);
    if (fillBtn) fillBtn.hidden = !res.uid;
  }

  el("rt-fill-form")?.addEventListener("click", () => {
    const res = transitViews.rt.data;
    if (!res || !res.uid) return;
    emitHaptic?.(false);
    onFillTransitToForm?.(res, buildTransitCardName(res));
  });

  function clearTransitQueryUi() {
    renderReadTransitCard(null);
  }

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
      showToast("请至少填写直达深链或 Android 应用包名", true);
      return null;
    }
    const recs = uri ? [{ type: "url", value1: uri }] : [];
    const b64 = bridge?.encodeMultiNdef?.(JSON.stringify(recs), pkg) || "";
    if (!b64) {
      showToast("编码失败，请检查深链或包名格式（包名需含小数点）", true);
      return null;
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
    const hasCoords = parts.length === 2 && !Number.isNaN(Number(parts[0])) && !Number.isNaN(Number(parts[1]));
    if (!dest && !hasCoords) {
      showToast("请输入目的地名称或经纬度坐标", true);
      return null;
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
      showToast("导航卡片编码失败", true);
      return null;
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
    const clean = mac.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
    if (clean.length !== 12) {
      showToast("请输入 12 位十六进制蓝牙 MAC 地址（如 AA:BB:CC:DD:EE:FF）", true);
      return null;
    }
    const devName = (el("tpl-bt-devname")?.value || "").trim();
    const b64 = bridge?.encodeMultiNdef?.(JSON.stringify([{ type: "bluetooth", value1: clean, value2: devName }]), "") || "";
    if (!b64) {
      showToast("蓝牙 OOB 编码失败", true);
      return null;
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
      showToast("请输入联系电话", true);
      return null;
    }
    const body = (el("tpl-move-body")?.value || "").trim();
    const uri = moveModeKey === "sms"
      ? `sms:${phone}${body ? `?body=${encodeURIComponent(body)}` : ""}`
      : `tel:${phone}`;
    const b64 = bridge?.encodeNdef?.("url", uri, "") || "";
    if (!b64) {
      showToast("联系卡片编码失败", true);
      return null;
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
        showToast("请输入快捷指令名称", true);
        return null;
      }
      uri = `shortcuts://run-shortcut?name=${encodeURIComponent(sc)}`;
      defaultName = `指令 · ${sc}`;
    } else {
      uri = (el("tpl-home-wh-url")?.value || "").trim();
      if (!uri) {
        showToast("请输入 Webhook 或自动化链接", true);
        return null;
      }
      defaultName = "智能家居场景";
    }
    const b64 = bridge?.encodeNdef?.("url", uri, "") || "";
    if (!b64) {
      showToast("智能家居卡片编码失败", true);
      return null;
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

  el("ntag-pwd-set-btn")?.addEventListener("click", () => {
    const newPassword = (el("ntag-pwd-new")?.value || "").trim();
    const currentPassword = (el("ntag-pwd-cur")?.value || "").trim();
    const protectRead = Boolean(el("ntag-pwd-protect-read")?.checked);
    if (!/^[0-9a-fA-F]{8}$/.test(newPassword.replace(/[^0-9a-fA-F]/g, ""))) {
      return showToast("请输入 8 位十六进制密码（如 1234ABCD）", true);
    }
    armProTool("ntag_set_pwd", { newPassword, currentPassword, protectRead }, "ntag-pwd-status", "已就绪：请将 NTAG213/215/216 贴纸贴近手机背面写入密码保护…");
  });

  el("ntag-pwd-verify-btn")?.addEventListener("click", () => {
    const password = (el("ntag-pwd-cur")?.value || el("ntag-pwd-new")?.value || "").trim();
    if (!/^[0-9a-fA-F]{8}$/.test(password.replace(/[^0-9a-fA-F]/g, ""))) {
      return showToast("请输入要校验的 8 位十六进制密码", true);
    }
    armProTool("ntag_verify_pwd", { password }, "ntag-pwd-status", "已就绪：请贴近贴纸验证硬件密码…");
  });

  el("ntag-pwd-clear-btn")?.addEventListener("click", () => {
    const currentPassword = (el("ntag-pwd-cur")?.value || el("ntag-pwd-new")?.value || "").trim();
    if (!/^[0-9a-fA-F]{8}$/.test(currentPassword.replace(/[^0-9a-fA-F]/g, ""))) {
      return showToast("请先输入当前 8 位十六进制密码以解除保护", true);
    }
    armProTool("ntag_clear_pwd", { currentPassword }, "ntag-pwd-status", "已就绪：请贴近贴纸解除硬件密码保护…");
  });

  el("ntag-dump-btn")?.addEventListener("click", () => {
    const password = (el("ntag-page-pwd")?.value || "").trim();
    armProTool("ntag_dump", { password }, "ntag-page-status", "请贴近 NTAG 贴纸读取底层内存页…");
  });

  el("ntag-write-page-btn")?.addEventListener("click", () => {
    const page = parseInt(el("ntag-write-page-num")?.value || "", 10);
    const hex = (el("ntag-write-page-hex")?.value || "").trim();
    const password = (el("ntag-page-pwd")?.value || "").trim();
    if (!Number.isInteger(page) || page < 4) {
      return showToast("安全保护：页号必须 >= 4（禁止改写 UID/静态锁定位）", true);
    }
    if (!/^[0-9a-fA-F]{8}$/.test(hex.replace(/[^0-9a-fA-F]/g, ""))) {
      return showToast("页数据必须为 4 字节（8 位十六进制，如 00 00 00 00）", true);
    }
    armProTool("ntag_write_page", { page, hex, password }, "ntag-page-status", `已就绪：请贴近贴纸写入第 ${page} 页…`);
  });

  el("ntag-export-bin")?.addEventListener("click", () => {
    if (!lastNtagDumpB64) {
      setStatus("ntag-page-status", "请先读取 NTAG 内存页或导入 .bin 文件", "error");
      return;
    }
    const cleanUid = (lastNtagUid || "ntag").replace(/[^0-9A-Fa-f]/g, "");
    bridge?.exportNtagBin?.(lastNtagDumpB64, `NTAG-${cleanUid || "dump"}.bin`);
  });

  el("ntag-import-bin")?.addEventListener("click", () => {
    bridge?.importNtagBin?.();
  });

  el("ntag-write-bin-btn")?.addEventListener("click", () => {
    if (!lastNtagDumpB64) {
      setStatus("ntag-page-status", "请先读取源贴纸或导入 .bin 文件", "error");
      return;
    }
    const password = (el("ntag-page-pwd")?.value || "").trim();
    confirmTask(
      "安全回写 NTAG 用户区？",
      "仅覆盖目标贴纸第 4 页至用户区末页，自动跳过 UID、静态/动态锁定位与密码配置页，不会锁死贴纸。",
      "确认进入回写",
      () => {
        armProTool("ntag_write_dump", { dumpBase64: lastNtagDumpB64, password }, "ntag-page-status", "已就绪：请将目标 NTAG 贴纸贴近手机背面安全回写用户页…");
      },
      false
    );
  });

  function renderNtagPages(res) {
    const wrap = el("ntag-pages-wrap");
    const list = el("ntag-pages-list");
    const meta = el("ntag-pages-meta");
    if (!wrap || !list) return;
    lastNtagPages = Array.isArray(res.pages) ? res.pages : [];
    if (res.dumpBase64) {
      lastNtagDumpB64 = res.dumpBase64;
      lastNtagUid = res.uid || "";
      if (el("ntag-export-bin")) el("ntag-export-bin").disabled = false;
      if (el("ntag-write-bin-btn")) el("ntag-write-bin-btn").disabled = false;
    }
    wrap.hidden = false;
    const cntTxt = res.counter >= 0 ? ` · 硬件计数 ${res.counter} 次` : "";
    const pwdTxt = res.passwordProtected ? " · 已设密码保护" : "";
    if (meta) meta.textContent = `${res.model || "NTAG"} · ${res.uid || "—"}${cntTxt}${pwdTxt}`;

    list.replaceChildren();
    for (const row of lastNtagPages) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "hex-page-row" + (row.locked ? " is-locked" : "");
      item.innerHTML =
        `<span class="hex-pg-num">P${escapeHtml(String(row.page).padStart(3, "0"))}</span>` +
        `<code class="hex-pg-bytes">${escapeHtml(row.hex)}</code>` +
        `<code class="hex-pg-ascii">${escapeHtml(row.ascii || "")}</code>` +
        `<span class="hex-pg-tag">${escapeHtml(row.region || "")}</span>`;
      item.addEventListener("click", () => {
        if (row.page >= 4 && !row.locked) {
          el("ntag-write-page-num").value = String(row.page);
          el("ntag-write-page-hex").value = row.hex;
          showToast(`已填入第 ${row.page} 页数据，可修改后写入`, false);
        }
      });
      list.append(item);
    }
  }

  el("m1-read-btn")?.addEventListener("click", () => {
    const keys = el("m1-extra-keys")?.value || "";
    armProTool("m1_read", { keys }, "m1-status", "请将 MIFARE Classic (M1) 门禁/校园卡贴近手机背面…");
  });

  el("m1-cuid-btn")?.addEventListener("click", () => {
    const uid = (el("m1-cuid-input")?.value || "").trim();
    const clean = uid.replace(/[^0-9a-fA-F]/g, "");
    if (clean.length !== 8) return showToast("CUID 0 块需要 4 字节（8 位十六进制）UID", true);
    const keys = el("m1-extra-keys")?.value || "";
    armProTool("m1_write_cuid", { uid, keys }, "m1-status", `已就绪：请将 CUID/FUID 空白卡贴近背面写入 UID ${uid}…`);
  });

  el("m1-export-mfd")?.addEventListener("click", () => {
    if (!lastM1DumpB64) return showToast("请先读取 M1 卡片或导入 .mfd 文件", true);
    const name = `M1-${(lastM1Uid || "dump").replace(/:/g, "")}.mfd`;
    bridge?.exportMfdDump?.(lastM1DumpB64, name);
  });

  el("m1-import-mfd")?.addEventListener("click", () => { bridge?.importMfdDump?.(); });

  el("m1-save-card")?.addEventListener("click", () => {
    const uid = lastM1Uid || (el("m1-cuid-input")?.value || "").trim();
    if (!uid) return showToast("暂无可保存的 M1 卡号", true);
    const card = makeCardShell({
      name: `M1 门禁卡 · ${uid.slice(-5)}`,
      kind: "uid",
      summary: `静态卡号 · ${uid}`,
      payloadText: uid,
      uid,
      sak: lastM1Meta?.sak || "08",
      atqa: lastM1Meta?.atqa || "0004",
      ats: "",
      theme: "copper",
    });
    saveGeneratedCard(card, false, "");
  });

  el("m1-write-dump-btn")?.addEventListener("click", () => {
    if (!lastM1DumpB64) return showToast("请先读取源 M1 卡或导入 .mfd 文件", true);
    const writeBlock0 = Boolean(el("m1-write-b0")?.checked);
    const keys = el("m1-extra-keys")?.value || "";
    confirmTask(
      "回写 M1 数据块？",
      writeBlock0
        ? "将把缓存的 Dump 数据块与 0 块（UID）写入目标 CUID 卡（自动跳过密钥控制块以防锁死）。"
        : "将把缓存的 Dump 用户数据块写入目标 M1 卡（跳过 0 块与密钥控制块）。",
      "准备写入",
      () => {
        armProTool("m1_write_dump", { dumpBase64: lastM1DumpB64, writeBlock0, keys }, "m1-status", "已就绪：请将目标 M1 / CUID 卡贴近手机背面完成写入…");
      }
    );
  });

  function renderM1Result(res) {
    lastM1DumpB64 = res.dumpBase64 || "";
    lastM1Uid = res.uid || "";
    lastM1Meta = { sak: res.sak || "", atqa: res.atqa || "" };
    if (lastM1Uid && el("m1-cuid-input") && !el("m1-cuid-input").value.trim()) {
      el("m1-cuid-input").value = lastM1Uid;
    }
    const expBtn = el("m1-export-mfd");
    const wrBtn = el("m1-write-dump-btn");
    if (expBtn) expBtn.disabled = !lastM1DumpB64;
    if (wrBtn) wrBtn.disabled = !lastM1DumpB64;

    const wrap = el("m1-dump-wrap");
    const pre = el("m1-dump-view");
    if (!wrap || !pre) return;
    wrap.hidden = false;
    const rfLine = [res.atqa ? `ATQA ${res.atqa}` : "", res.sak ? `SAK ${res.sak}` : ""].filter(Boolean).join(" · ");
    const lines = [`UID: ${res.uid || "—"}${rfLine ? ` | ${rfLine}` : ""} | 容量: ${res.size || 0} B | 已解密: ${res.unlockedSectors}/${res.sectorCount}`];
    for (const sec of res.sectors || []) {
      lines.push(`\n[扇区 ${String(sec.sector).padStart(2, "0")}] ${sec.unlocked ? `已解密 (KeyA=${sec.keyA || "-"} KeyB=${sec.keyB || "-"})` : "加密（未命中字典）"}`);
      for (const blk of sec.blocks || []) {
        const displayHex = blk.unread ? "[未解密/读取失败]" : blk.hex;
        lines.push(`  B${String(blk.block).padStart(2, "0")}${blk.isTrailer ? "*" : " "} ${displayHex}`);
      }
    }
    pre.textContent = lines.join("\n");
  }

  const APDU_PRESETS = {
    tunion: { protocol: "isodep", commands: "# 选中交通联合 T-Union 并查余额\n00 A4 04 00 08 A0 00 00 06 32 01 01 05 00\n80 5C 00 02 04" },
    ndef: { protocol: "isodep", commands: "# Type 4 NDEF 握手读取 CC 文件\n00 A4 04 00 07 D2 76 00 00 85 01 01 00\n00 A4 00 0C 02 E1 03\n00 B0 00 00 0F" },
    pse: { protocol: "isodep", commands: "# 选择非接支付环境 PPSE (2PAY.SYS.DDF01)\n00 A4 04 00 0E 32 50 41 59 2E 53 59 53 2E 44 44 46 30 31 00" },
    ntag_ver: { protocol: "nfca", commands: "# NTAG GET_VERSION & READ_CNT & READ Page 0-3\n60\n39 02\n30 00" },
  };

  el("apdu-presets")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-apdu-preset]");
    if (!btn) return;
    const p = APDU_PRESETS[btn.dataset.apduPreset];
    if (!p) return;
    if (el("apdu-proto")) el("apdu-proto").value = p.protocol;
    if (el("apdu-script")) el("apdu-script").value = p.commands;
    emitHaptic?.(false);
  });

  el("apdu-run-btn")?.addEventListener("click", () => {
    const protocol = el("apdu-proto")?.value || "isodep";
    const commands = (el("apdu-script")?.value || "").trim();
    if (!commands) return showToast("请先输入十六进制指令或选择一个预设", true);
    armProTool("raw_apdu", { protocol, commands }, "apdu-status", `已就绪 (${protocol.toUpperCase()})：请贴近卡片执行指令脚本…`);
  });

  function renderRawApduResult(res) {
    const out = el("apdu-output");
    if (!out) return;
    out.hidden = false;
    const lines = [`[${res.protocol}] UID: ${res.uid || "—"}`];
    for (const r of res.results || []) {
      lines.push(`>> ${r.tx}`);
      if (r.ok) lines.push(`<< ${r.rx || "(empty)"}  ${r.sw ? `SW=${r.sw} ` : ""}(${r.ms} ms)`);
      else lines.push(`!! ERROR: ${r.error} (${r.ms} ms)`);
    }
    out.textContent = lines.join("\n");
  }

  function renderMultiRecords() {
    const box = el("multi-rec-list");
    if (!box) return;
    box.replaceChildren();
    multiRecords.forEach((rec, idx) => {
      const card = document.createElement("div");
      card.className = "multi-rec-item";

      const head = document.createElement("div");
      head.className = "multi-rec-head";
      const sel = document.createElement("select");
      sel.innerHTML = [
        ["url", "网址 URI"],
        ["text", "纯文本"],
        ["wifi", "Wi-Fi 配网"],
        ["bluetooth", "蓝牙 OOB 一碰配对"],
        ["tel", "一键拨号"],
        ["sms", "发送短信"],
        ["mailto", "发送邮件"],
        ["geo", "地理坐标"],
        ["mime", "自定义 MIME 数据"],
      ].map(([v, l]) => `<option value="${v}"${rec.type === v ? " selected" : ""}>${l}</option>`).join("");
      sel.addEventListener("change", () => {
        multiRecords[idx] = { type: sel.value, value1: "", value2: "", value3: "", value4: "" };
        renderMultiRecords();
      });

      const del = document.createElement("button");
      del.type = "button";
      del.className = "mini-action danger-mini";
      del.textContent = "删除";
      del.disabled = multiRecords.length <= 1;
      del.addEventListener("click", () => {
        multiRecords.splice(idx, 1);
        renderMultiRecords();
      });
      head.append(sel, del);
      card.append(head);

      const p1 = {
        url: "https:// 或深链（如 alipays://）",
        text: "输入纯文本内容",
        wifi: "Wi-Fi 名称 (SSID)",
        bluetooth: "蓝牙 MAC 地址（如 AA:BB:CC:DD:EE:FF）",
        tel: "电话号码（如 13800138000）",
        sms: "收件人号码",
        mailto: "收件人邮箱",
        geo: "纬度,经度（如 39.9042,116.4074）",
        mime: "MIME 类型（如 text/plain 或 application/json）",
      }[rec.type] || "内容";

      const i1 = document.createElement("input");
      i1.type = "text";
      i1.placeholder = p1;
      i1.value = rec.value1 || "";
      i1.addEventListener("input", () => { multiRecords[idx].value1 = i1.value; });
      card.append(i1);

      if (["wifi", "bluetooth", "sms", "mailto", "mime"].includes(rec.type)) {
        const i2 = document.createElement("input");
        i2.type = "text";
        i2.placeholder = rec.type === "wifi"
          ? "Wi-Fi 密码（开放网络留空）"
          : rec.type === "bluetooth"
            ? "蓝牙设备名称（如 Marshall）"
            : rec.type === "sms"
              ? "短信正文"
              : rec.type === "mime"
                ? "数据负载（纯文本或 JSON）"
                : "邮件主题";
        i2.value = rec.value2 || "";
        i2.addEventListener("input", () => { multiRecords[idx].value2 = i2.value; });
        card.append(i2);
      }
      box.append(card);
    });
  }

  el("multi-rec-add")?.addEventListener("click", () => {
    if (multiRecords.length >= 6) return showToast("最多组合 6 条 NDEF 记录", true);
    multiRecords.push({ type: "text", value1: "", value2: "", value3: "", value4: "" });
    renderMultiRecords();
  });

  function buildCompositeCardObject() {
    const valid = multiRecords.filter((r) => (r.value1 || "").trim().length > 0);
    const aar = (el("multi-aar-pkg")?.value || "").trim();
    if (valid.length === 0 && !aar) {
      showToast("请至少填写一条记录或 AAR 应用包名", true);
      return null;
    }
    const b64 = bridge?.encodeMultiNdef?.(JSON.stringify(valid), aar) || "";
    if (!b64) {
      showToast("复合 NDEF 编码失败，请检查 MAC/链接格式", true);
      return null;
    }
    const name = (el("multi-card-name")?.value || "").trim() || `复合卡 (${valid.length}条${aar ? "+AAR" : ""})`;
    const summaryParts = valid.map((r) => `${r.type.toUpperCase()}:${r.value1.trim().slice(0, 24)}`);
    if (aar) summaryParts.push(`AAR:${aar}`);
    const c = makeCardShell({
      name,
      kind: "multi",
      summary: summaryParts.join(" · "),
      payloadText: valid[0]?.value1?.trim() || aar,
      aarPkg: aar,
      multiRecords: valid.map((r) => ({ type: r.type, value1: r.value1 || "", value2: r.value2 || "", value3: r.value3 || "", value4: r.value4 || "" })),
      ndefBase64: b64,
      theme: "indigo",
    });
    c.wifiPass = valid.find((r) => r.type === "wifi")?.value2 || "";
    return c;
  }

  function saveOrUpdateCompositeCard(goWrite) {
    const built = buildCompositeCardObject();
    if (!built || !String(built.ndefBase64 || "").trim()) {
      if (built) showToast("复合 NDEF 编码失败，已阻止保存", true);
      return;
    }
    if (editingMultiCardId) {
      const targetId = editingMultiCardId;
      const ok = commitCards((draft) => {
        const t = draft.find((x) => x.id === targetId);
        if (!t) return draft;
        t.name = built.name;
        t.kind = "multi";
        t.summary = built.summary;
        t.payloadText = built.payloadText;
        t.aarPkg = built.aarPkg;
        t.multiRecords = built.multiRecords;
        t.wifiPass = built.wifiPass;
        t.ndefBase64 = built.ndefBase64;
        t.updatedAt = Date.now();
        return draft;
      });
      if (!ok) return;
      if (targetId === hwState.activeHceId && built.ndefBase64) {
        bridge?.activateHceCard?.(targetId, built.name || "NFC 贴纸", built.ndefBase64);
      }
      renderWallet();
      renderWriteSources();
      closeToolSheet();
      if (goWrite) {
        openDetail?.(null);
        selectWriteWithCard(targetId);
        showToast(`已更新「${built.name}」，贴近贴纸即可覆写`, false);
      } else {
        showToast(`已更新复合卡「${built.name}」`, false);
      }
      return;
    }
    saveGeneratedCard(built, goWrite, "multi-ndef");
  }

  el("multi-save-btn")?.addEventListener("click", () => saveOrUpdateCompositeCard(false));
  el("multi-write-btn")?.addEventListener("click", () => saveOrUpdateCompositeCard(true));

  function renderUidAutoRules() {
    const list = el("uid-auto-list");
    const cardSel = el("uid-auto-card");
    if (cardSel) {
      const prev = cardSel.value;
      cardSel.replaceChildren();
      for (const c of getCards()) {
        const opt = document.createElement("option");
        opt.value = c.id;
        opt.textContent = c.name || c.id;
        cardSel.append(opt);
      }
      if (prev) cardSel.value = prev;
    }
    if (!list) return;
    list.replaceChildren();
    if (uidAutoRules.length === 0) {
      const p = document.createElement("p");
      p.className = "micro-note";
      p.textContent = "暂无绑定规则：把废旧门禁卡/公交卡的 UID 绑定到指定动作，开启监听后一贴即触发";
      list.append(p);
      return;
    }
    uidAutoRules.forEach((rule, idx) => {
      const row = document.createElement("div");
      row.className = "asset-row";
      const info = document.createElement("div");
      info.className = "asset-meta";
      info.innerHTML = `<strong>${escapeHtml(rule.label || rule.uid)}</strong><span class="micro-note">UID ${escapeHtml(rule.uid)} → ${escapeHtml(rule.actionSummary)}</span>`;
      const del = document.createElement("button");
      del.type = "button";
      del.className = "mini-action danger-mini";
      del.textContent = "移除";
      del.addEventListener("click", () => {
        uidAutoRules.splice(idx, 1);
        saveJson(UID_AUTO_KEY, uidAutoRules);
        renderUidAutoRules();
      });
      row.append(info, del);
      list.append(row);
    });
  }

  el("uid-auto-type")?.addEventListener("change", () => {
    const mode = el("uid-auto-type").value;
    if (el("uid-auto-card-wrap")) el("uid-auto-card-wrap").hidden = mode !== "card";
    if (el("uid-auto-value-wrap")) el("uid-auto-value-wrap").hidden = mode === "card";
  });

  el("uid-auto-add-btn")?.addEventListener("click", () => {
    const uid = normalizeUid(el("uid-auto-uid")?.value || "");
    if (uid.replace(/:/g, "").length < 8) return showToast("请输入有效的实体卡 UID（至少 8 位十六进制）", true);
    const actionType = el("uid-auto-type")?.value || "url";
    const label = (el("uid-auto-label")?.value || "").trim() || `废卡 ${uid.slice(-5)}`;
    let actionValue = "";
    let actionSummary = "";
    if (actionType === "card") {
      const cid = el("uid-auto-card")?.value || "";
      const c = getCards().find((x) => x.id === cid);
      if (!c) return showToast("请先选择要触发的卡包卡片", true);
      actionValue = cid;
      actionSummary = `本机触发「${c.name}」`;
    } else if (actionType === "url") {
      actionValue = (el("uid-auto-value")?.value || "").trim();
      if (!actionValue) return showToast("请填写要打开的链接或深链", true);
      actionSummary = `打开链接 ${actionValue.slice(0, 28)}`;
    } else {
      actionValue = (el("uid-auto-value")?.value || "").trim();
      if (!actionValue) return showToast("请填写要自动复制的文本", true);
      actionSummary = `复制文本「${actionValue.slice(0, 18)}」`;
    }
    const existingIdx = uidAutoRules.findIndex((r) => r.uid === uid);
    const entry = { uid, label, actionType, actionValue, actionSummary };
    if (existingIdx >= 0) uidAutoRules[existingIdx] = entry;
    else uidAutoRules.unshift(entry);
    saveJson(UID_AUTO_KEY, uidAutoRules);
    renderUidAutoRules();
    showToast(`已绑定 UID ${uid}`, false);
  });

  el("uid-auto-listen-btn")?.addEventListener("click", () => {
    armProTool("uid_auto", {}, "uid-auto-status", "UID 自动化监听已开启：贴近已绑定废卡立即执行动作（未绑定卡片会自动填入上方 UID 栏）");
  });

  function handleUidAutoTag(info) {
    const uid = normalizeUid(info?.uid || "");
    if (!uid) return;
    if (el("uid-auto-uid")) el("uid-auto-uid").value = uid;
    const rule = uidAutoRules.find((r) => r.uid === uid);
    if (!rule) {
      setStatus("uid-auto-status", `识别到未绑定 UID：${uid}（已自动填入上方输入框，可直接绑定动作）`, "");
      return;
    }
    setStatus("uid-auto-status", `已触发「${rule.label}」→ ${rule.actionSummary}`, "ok");
    if (rule.actionType === "card") {
      triggerCardLocalById?.(rule.actionValue);
    } else if (rule.actionType === "url") {
      bridge?.triggerLocalCard?.("", "url", rule.actionValue, "", uid);
    } else if (rule.actionType === "copy") {
      bridge?.copyText?.(rule.actionValue);
      showToast(`已复制：${rule.actionValue.slice(0, 24)}`, false);
    }
  }

  function recordStickerWrite(tagUid, card) {
    const uid = normalizeUid(tagUid);
    if (!uid || !card || !card.id || !card.ndefBase64) return;
    stickerAssets[uid] = {
      tagUid: uid,
      cardId: card.id,
      cardName: card.name || "NFC 贴纸",
      ndefHash: simpleHash(card.ndefBase64),
      writtenAt: Date.now(),
    };
    saveJson(ASSET_TRACK_KEY, stickerAssets);
    renderStickerAssets();
  }

  function lookupStickerAsset(tagUid, liveInfo = null) {
    const uid = normalizeUid(tagUid);
    if (!uid) return null;
    const rec = stickerAssets[uid];
    if (!rec) return null;
    const card = getCards().find((c) => c.id === rec.cardId) || null;
    const cardHash = card?.ndefBase64 ? simpleHash(card.ndefBase64) : "";
    let outOfSync = Boolean(cardHash && cardHash !== rec.ndefHash);
    let syncReason = outOfSync ? "card_updated" : "history_only";
    if (liveInfo && cardHash) {
      if (liveInfo.ndefReadStatus === "read_error") {
        outOfSync = false;
        syncReason = "read_error";
      } else if (!liveInfo.hasNdef || !liveInfo.ndefBase64) {
        outOfSync = true;
        syncReason = "tag_empty";
      } else if (simpleHash(liveInfo.ndefBase64) !== cardHash) {
        outOfSync = true;
        syncReason = "tag_modified";
      } else {
        outOfSync = false;
        syncReason = "verified_match";
      }
    }
    return { ...rec, card, outOfSync, syncReason };
  }

  function renderStickerAssets() {
    const list = el("sticker-assets-list");
    if (!list) return;
    list.replaceChildren();
    const entries = Object.values(stickerAssets).sort((a, b) => (b.writtenAt || 0) - (a.writtenAt || 0));
    if (entries.length === 0) {
      const p = document.createElement("p");
      p.className = "micro-note";
      p.textContent = "在「写入」页将卡包卡片写入实体贴纸后，会自动在此记录贴纸 UID 与同步状态";
      list.append(p);
      return;
    }
    const cardsList = getCards();
    for (const rec of entries) {
      const card = cardsList.find((c) => c.id === rec.cardId);
      const outOfSync = Boolean(card && card.ndefBase64 && simpleHash(card.ndefBase64) !== rec.ndefHash);
      const row = document.createElement("div");
      row.className = "asset-row";

      const meta = document.createElement("div");
      meta.className = "asset-meta";
      meta.innerHTML = buildStickerAssetMetaHtml({
        cardName: card?.name || rec.cardName,
        tagUid: rec.tagUid,
        timeText: fmtShortTime(rec.writtenAt),
        outOfSync,
        cardMissing: !card,
      });

      const actions = document.createElement("div");
      actions.className = "asset-actions";
      if (card?.ndefBase64 && outOfSync) {
        const syncBtn = document.createElement("button");
        syncBtn.type = "button";
        syncBtn.className = "mini-action accent-action";
        syncBtn.textContent = "一键同步";
        syncBtn.addEventListener("click", () => {
          closeToolSheet();
          openDetail?.(null);
          if (typeof syncSticker === "function") {
            syncSticker(card.id, { uid: rec.tagUid });
          } else {
            selectWriteWithCard(card.id);
          }
        });
        actions.append(syncBtn);
      }
      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "mini-action";
      rmBtn.textContent = "解绑";
      rmBtn.addEventListener("click", () => {
        delete stickerAssets[rec.tagUid];
        saveJson(ASSET_TRACK_KEY, stickerAssets);
        renderStickerAssets();
      });
      actions.append(rmBtn);

      row.append(meta, actions);
      list.append(row);
    }
  }

  function renderApduLogs() {
    const box = el("hce-sniffer-log");
    if (!box) return;
    if (apduLogs.length === 0) {
      box.textContent = "暂无 APDU 通信记录（开启卡片模拟并让读卡器/另一台手机贴近即可实时抓包）";
      return;
    }
    const lines = apduLogs.slice(-60).reverse().map((it) => {
      const d = new Date(it.time || Date.now());
      const ts = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
      return `[${ts}] ${it.note ? `(${it.note}) ` : ""}${it.ms}ms SW=${it.sw || "--"}\n  RX: ${it.rx}\n  TX: ${it.tx}`;
    });
    box.textContent = lines.join("\n\n");
  }

  function renderCustomApduRules() {
    const list = el("hce-rule-list");
    if (!list) return;
    list.replaceChildren();
    if (customApduRules.length === 0) {
      const p = document.createElement("p");
      p.className = "micro-note";
      p.textContent = "暂无自定义应答规则（命中前缀时优先返回自定义十六进制响应）";
      list.append(p);
      return;
    }
    customApduRules.forEach((rule, idx) => {
      const row = document.createElement("div");
      row.className = "asset-row";
      const meta = document.createElement("div");
      meta.className = "asset-meta";
      meta.innerHTML =
        `<strong>${escapeHtml(rule.label || "自定义规则")}</strong>` +
        `<span class="micro-note">RX ${escapeHtml(rule.matchPrefix)}* → TX ${escapeHtml(rule.responseHex)}</span>`;
      const del = document.createElement("button");
      del.type = "button";
      del.className = "mini-action danger-mini";
      del.textContent = "删除";
      del.addEventListener("click", () => {
        customApduRules.splice(idx, 1);
        bridge?.saveCustomApduRules?.(JSON.stringify(customApduRules));
        renderCustomApduRules();
      });
      row.append(meta, del);
      list.append(row);
    });
  }

  function refreshHceDebugUi() {
    try { apduLogs = JSON.parse(bridge?.getHceApduLogs?.() || "[]"); } catch { apduLogs = []; }
    try { customApduRules = JSON.parse(bridge?.getCustomApduRules?.() || "[]"); } catch { customApduRules = []; }
    try { customHceAids = JSON.parse(bridge?.getCustomHceAids?.() || "[]"); } catch { customHceAids = []; }
    if (el("hce-custom-apdu-toggle")) {
      el("hce-custom-apdu-toggle").checked = Boolean(bridge?.isCustomApduEnabled?.());
    }
    if (el("hce-custom-aids-input") && customHceAids.length > 0 && !el("hce-custom-aids-input").value.trim()) {
      el("hce-custom-aids-input").value = customHceAids.join("\n");
    }
    renderApduLogs();
    renderCustomApduRules();
  }

  el("hce-sniffer-clear")?.addEventListener("click", () => {
    bridge?.clearHceApduLogs?.();
    apduLogs = [];
    renderApduLogs();
  });

  el("hce-sniffer-copy")?.addEventListener("click", () => {
    const txt = el("hce-sniffer-log")?.textContent || "";
    if (txt) {
      bridge?.copyText?.(txt);
      showToast("已复制 HCE APDU 抓包日志", false);
    }
  });

  el("hce-custom-apdu-toggle")?.addEventListener("change", (e) => {
    bridge?.setCustomApduEnabled?.(e.target.checked);
    showToast(e.target.checked ? "已开启自定义 APDU 应答规则" : "已关闭自定义 APDU 应答", false);
  });

  el("hce-rule-add")?.addEventListener("click", () => {
    const label = (el("hce-rule-label")?.value || "").trim() || "自定义规则";
    const matchPrefix = (el("hce-rule-match")?.value || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase();
    const responseHex = (el("hce-rule-resp")?.value || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase();
    if (matchPrefix.length < 4 || matchPrefix.length % 2 !== 0) {
      return showToast("匹配前缀须为偶数位十六进制（如 00A40400）", true);
    }
    if (responseHex.length < 4 || responseHex.length % 2 !== 0) {
      return showToast("应答报文须包含状态字 SW（如 9000）", true);
    }
    customApduRules.unshift({ label, matchPrefix, responseHex, enabled: true });
    bridge?.saveCustomApduRules?.(JSON.stringify(customApduRules));
    el("hce-rule-match").value = "";
    el("hce-rule-resp").value = "";
    renderCustomApduRules();
    showToast("已添加自定义 APDU 应答规则", false);
  });

  el("hce-aid-apply")?.addEventListener("click", () => {
    const raw = (el("hce-custom-aids-input")?.value || "").trim();
    const list = raw ? raw.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean) : [];
    try {
      const res = JSON.parse(bridge?.setCustomHceAids?.(JSON.stringify(list)) || "{}");
      setStatus("hce-aid-status", res.message || "已更新自定义 AID", res.ok ? "ok" : "error");
    } catch {
      setStatus("hce-aid-status", "注册自定义 AID 异常", "error");
    }
  });

  const RF_PRESETS = {
    m1_1k:   { label: "MIFARE Classic 1K", atqa: "0004", sak: "08", ats: "" },
    m1_4k:   { label: "MIFARE Classic 4K", atqa: "0002", sak: "18", ats: "" },
    ntag215: { label: "NTAG215", atqa: "0044", sak: "00", ats: "" },
    desfire: { label: "MIFARE DESFire", atqa: "0344", sak: "20", ats: "7577810280" },
    cpu:     { label: "CPU 门禁卡", atqa: "0004", sak: "20", ats: "78807002" },
  };

  el("sync-full-rf")?.addEventListener("change", (e) => {
    bridge?.setSyncFullRf?.(e.target.checked);
    showToast(e.target.checked ? "已开启全量射频模拟 (ATQA/SAK/ATS)" : "已关闭全量射频同步", false);
  });

  el("root-rf-presets")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-rf-preset]");
    if (!btn) return;
    const p = RF_PRESETS[btn.dataset.rfPreset];
    if (!p) return;
    if (el("root-rf-atqa")) el("root-rf-atqa").value = p.atqa;
    if (el("root-rf-sak")) el("root-rf-sak").value = p.sak;
    if (el("root-rf-ats")) el("root-rf-ats").value = p.ats;
    if (el("sync-full-rf") && !el("sync-full-rf").checked) {
      el("sync-full-rf").checked = true;
      bridge?.setSyncFullRf?.(true);
    }
    emitHaptic?.(false);
    showToast(`已载入「${p.label}」射频参数模板`, false);
  });

  el("root-rf-apply-btn")?.addEventListener("click", () => {
    const uid = (el("root-rf-uid")?.value || "").trim();
    const atqa = (el("root-rf-atqa")?.value || "").trim();
    const sak = (el("root-rf-sak")?.value || "").trim();
    const ats = (el("root-rf-ats")?.value || "").trim();
    const hexLen = uid.replace(/[^0-9a-fA-F]/g, "").length;
    if (hexLen !== 8 && hexLen !== 14) {
      return showToast("请输入 4 字节（8位）或 7 字节（14位）十六进制 UID", true);
    }
    confirmTask(
      "应用全量射频参数？",
      `将通过无痕 mount --bind 挂载 UID=${uid}${atqa ? ` · ATQA=${atqa}` : ""}${sak ? ` · SAK=${sak}` : ""}${ats ? ` · ATS=${ats}` : ""}，期间 NFC 会重启约 2 秒。`,
      "立即应用",
      () => {
        if (el("sync-full-rf") && !el("sync-full-rf").checked) {
          el("sync-full-rf").checked = true;
          bridge?.setSyncFullRf?.(true);
        }
        bridge?.applyRootUidFullAsync?.("__custom_rf__", uid, sak, atqa, ats);
        showToast("正在挂载全量射频参数…", false);
      }
    );
  });

  registerVaultEvents({
    onProToolResult(res) {
      if (!activeProTool) return;
      const resSid = String(res?.proSessionId || "");
      if (resSid && activeProSessionId && resSid !== activeProSessionId) return;
      if (res?.tool && res.tool !== activeProTool) return;
      const tool = res?.tool || activeProTool;
      activeProTool = "";
      activeProSessionId = "";
      syncProButtons();
      const ok = Boolean(res?.ok);
      const msg = res?.message || (ok ? "操作成功" : "操作失败");

      if (tool === "ntag_set_pwd" || tool === "ntag_clear_pwd" || tool === "ntag_verify_pwd") {
        setStatus("ntag-pwd-status", msg, ok ? "ok" : "error");
      } else if (tool === "ntag_dump") {
        setStatus("ntag-page-status", msg, ok ? "ok" : "error");
        if (ok) renderNtagPages(res);
      } else if (tool === "ntag_write_page" || tool === "ntag_write_dump") {
        setStatus("ntag-page-status", msg, ok ? "ok" : "error");
      } else if (tool === "m1_read") {
        setStatus("m1-status", msg, ok ? "ok" : "error");
        if (ok) renderM1Result(res);
      } else if (tool === "m1_write_cuid" || tool === "m1_write_dump") {
        setStatus("m1-status", msg, ok ? "ok" : "error");
      } else if (tool === "raw_apdu") {
        setStatus("apdu-status", msg, ok ? "ok" : "error");
        if (ok) renderRawApduResult(res);
      } else if (tool === "tag_checkup") {
        if (ok) {
          setStatus("checkup-status", msg, "ok");
          renderCheckupResult(res);
        } else {
          clearCheckupResult();
          setStatus("checkup-status", msg, "error");
        }
      }
      if (!ok) showToast(msg, true);
    },

    onUidAutoTag(info) { handleUidAutoTag(info); },
    onM1KeyDictFile(res) {
      if (!res) return;
      if (!res.ok) {
        showToast(res.message || "密钥字典操作失败", true);
        return;
      }
      if (Array.isArray(res.keys)) {
        m1DictKeys = res.keys;
        renderM1Dict();
      }
      showToast(res.message || "密钥字典已更新", false);
    },
    onAutomationResult(res) {
      if (!res) return;
      showToast(res.message || (res.ok ? "组合任务已执行" : "组合任务执行受限"), !res.ok);
    },

    onMfdFile(res) {
      if (!res || res.cancel) return;
      if (!res.ok) {
        showToast(res.message || "文件操作失败", true);
        return;
      }
      if (res.action === "import" && res.dumpBase64) {
        lastM1DumpB64 = res.dumpBase64;
        lastM1Uid = res.uid || "";
        if (el("m1-cuid-input") && lastM1Uid) el("m1-cuid-input").value = lastM1Uid;
        if (el("m1-export-mfd")) el("m1-export-mfd").disabled = false;
        if (el("m1-write-dump-btn")) el("m1-write-dump-btn").disabled = false;
        setStatus("m1-status", res.message, "ok");
      }
      showToast(res.message || "操作完成", false);
    },

    onNtagBinFile(res) {
      if (!res || res.cancel) return;
      if (!res.ok) {
        setStatus("ntag-page-status", res.message || ".bin 文件操作失败", "error");
        return;
      }
      if (res.action === "import" && res.dumpBase64) {
        lastNtagDumpB64 = res.dumpBase64;
        if (el("ntag-export-bin")) el("ntag-export-bin").disabled = false;
        if (el("ntag-write-bin-btn")) el("ntag-write-bin-btn").disabled = false;
      }
      setStatus("ntag-page-status", res.message || "操作完成", "ok");
    },

    onSerialCsvFile(res) {
      if (!res || res.cancel) return;
      if (!res.ok) {
        setStatus("serial-status", res.message || "CSV 操作失败", "error");
        return;
      }
      if (res.action === "import") {
        const parsed = parseCsvBatchLines(res.csvText || "", SERIAL_MAX_ITEMS);
        if (!parsed.items.length) {
          setStatus("serial-status", "CSV 文件中未解析到有效条目", "error");
          return;
        }
        if (el("serial-lines")) el("serial-lines").value = parsed.items.join("\n");
        updateSerialListHint();
        const extra = parsed.truncated ? `（原 ${parsed.totalFound} 条，已截取前 ${SERIAL_MAX_ITEMS} 条）` : "";
        setStatus("serial-status", `已从 CSV 导入 ${parsed.items.length} 条清单${extra}`, "ok");
        return;
      }
      setStatus("serial-status", res.message || "已导出 CSV 清单", "ok");
    },

    onApduPacket(pkt) {
      if (!pkt) return;
      apduLogs.push(pkt);
      if (apduLogs.length > 120) apduLogs.shift();
      renderApduLogs();
    },
  });

  renderMultiRecords();
  renderStickerAssets();
  renderUidAutoRules();


  // =========================================================================
  // v3.1.0 A. Sticker Health Checkup & Magic Card Probe
  // =========================================================================
  function renderCheckupResult(res) {
    const box = el("checkup-result");
    if (!box) return;
    const h = res?.health || {};
    box.hidden = false;
    if (el("checkup-chip")) el("checkup-chip").textContent = h.chipFamily || res.chipModel || "NFC 标签";
    if (el("checkup-score")) {
      const sc = h.score || "良好";
      el("checkup-score").textContent = sc;
      el("checkup-score").classList.toggle("is-warn", sc !== "良好");
    }
    const maxCap = Number(h.capacityMax ?? res.maxSize) || 0;
    const usedCap = Number(h.capacityUsed ?? res.ndefSize) || 0;
    const pct = Number(h.capacityPct) || (maxCap > 0 ? Math.min(100, Math.round((usedCap * 100) / maxCap)) : 0);
    if (el("checkup-cap-wrap")) el("checkup-cap-wrap").hidden = maxCap <= 0;
    if (el("checkup-cap-fill")) {
      el("checkup-cap-fill").style.width = `${pct}%`;
      el("checkup-cap-fill").classList.toggle("is-warn", pct >= 75 && pct < 92);
      el("checkup-cap-fill").classList.toggle("is-danger", pct >= 92);
    }
    if (el("checkup-uid")) el("checkup-uid").textContent = res.uid || "—";
    if (el("checkup-magic")) el("checkup-magic").textContent = h.magicType || "—";
    if (el("checkup-lock")) el("checkup-lock").textContent = h.lockStatus || (res.writable ? "可写" : "只读");
    const capParts = [];
    if (maxCap > 0) capParts.push(`${usedCap} / ${maxCap} B (${pct}%)`);
    if (typeof h.counter === "number" && h.counter >= 0) capParts.push(`计数 ${h.counter}`);
    if (el("checkup-cap-txt")) el("checkup-cap-txt").textContent = capParts.join(" · ") || "—";
    if (el("checkup-rf")) el("checkup-rf").textContent = [res.sak ? `SAK ${res.sak}` : "", res.atqa ? `ATQA ${res.atqa}` : ""].filter(Boolean).join(" · ") || "—";
    if (el("checkup-techs")) el("checkup-techs").textContent = res.techs || "—";
    const warnEl = el("checkup-warnings");
    const warns = Array.isArray(h.warnings) ? h.warnings : [];
    if (warnEl) {
      warnEl.hidden = warns.length === 0;
      warnEl.textContent = warns.length ? `注意事项：${warns.join("；")}` : "";
    }
    const assetRow = el("checkup-asset-row");
    const assetEl = el("checkup-asset");
    if (assetRow && assetEl) {
      const asset = res.uid ? lookupStickerAsset(res.uid, res) : null;
      if (asset && asset.card) {
        assetRow.hidden = false;
        const cname = asset.card.name || asset.cardName || "已关联卡片";
        assetEl.textContent = asset.syncReason === "read_error"
          ? `「${cname}」· 未能核对内容`
          : asset.syncReason === "tag_empty"
            ? `「${cname}」· 标签为空，待同步`
            : asset.syncReason === "tag_modified"
              ? `「${cname}」· 实读不一致，待同步`
              : asset.outOfSync
                ? `「${cname}」· 卡包已更新，待同步`
                : `「${cname}」· 实读核对一致`;
      } else {
        assetRow.hidden = true;
        assetEl.textContent = "—";
      }
    }
  }

  function clearCheckupResult() {
    if (el("checkup-result")) el("checkup-result").hidden = true;
    for (const id of ["checkup-chip", "checkup-uid", "checkup-magic", "checkup-lock", "checkup-cap-txt", "checkup-rf", "checkup-techs"]) {
      if (el(id)) el(id).textContent = "—";
    }
    if (el("checkup-score")) {
      el("checkup-score").textContent = "良好";
      el("checkup-score").classList.remove("is-warn");
    }
    if (el("checkup-cap-wrap")) el("checkup-cap-wrap").hidden = true;
    if (el("checkup-cap-fill")) {
      el("checkup-cap-fill").style.width = "0%";
      el("checkup-cap-fill").classList.remove("is-warn", "is-danger");
    }
    if (el("checkup-warnings")) {
      el("checkup-warnings").hidden = true;
      el("checkup-warnings").textContent = "";
    }
    if (el("checkup-asset-row")) el("checkup-asset-row").hidden = true;
    if (el("checkup-asset")) el("checkup-asset").textContent = "—";
    setStatus("checkup-status", "");
  }

  el("checkup-run-btn")?.addEventListener("click", () => {
    if (activeProTool !== "tag_checkup") clearCheckupResult();
    armProTool("tag_checkup", {}, "checkup-status", "请将实体贴纸或门禁卡贴近手机背面，执行无损体检与魔术卡探测…");
  });

  // =========================================================================
  // v3.1.0 B. Batch Serialized NFC Writer
  // =========================================================================
  let serialMode = "pattern"; // pattern | list
  let serialKind = "url";     // url | text
  let serialMachine = createSerialQueueState();
  let serialBatchSeq = 0;
  let serialAttemptSeq = 0;
  let serialNextTimer = 0;
  const serialSeenOps = new Set();

  function applySerialTransition(event) {
    const next = transitionSerialQueue(serialMachine, event);
    serialMachine = next.state;
    serialActive = serialMachine.active;
    return next;
  }

  function updateSerialListHint() {
    const hint = el("serial-list-hint");
    if (!hint) return;
    const count = buildSerialQueueSpec({ mode: "list", linesText: el("serial-lines")?.value || "" }).rawLineCount;
    hint.textContent = count > SERIAL_MAX_ITEMS
      ? `有效条目：${count} / ${SERIAL_MAX_ITEMS}（超出单批上限，请拆批后再写入）`
      : `有效条目：${count} / ${SERIAL_MAX_ITEMS}`;
    hint.classList.toggle("is-error", count > SERIAL_MAX_ITEMS);
  }

  function buildSerialQueue() {
    return buildSerialQueueSpec({
      mode: serialMode,
      template: el("serial-template")?.value || "",
      start: el("serial-start")?.value || "1",
      pad: el("serial-pad")?.value || "3",
      count: el("serial-count")?.value || "10",
      linesText: el("serial-lines")?.value || "",
      maxItems: SERIAL_MAX_ITEMS,
    });
  }

  function clearSerialTimer() {
    if (serialNextTimer) {
      clearTimeout(serialNextTimer);
      serialNextTimer = 0;
    }
  }

  function canSkipCurrentSerial() {
    return summarizeSerialQueue(serialMachine).canSkip;
  }

  function syncSerialUi() {
    const view = summarizeSerialQueue(serialMachine);
    const startBtn = el("serial-start-btn");
    const skipBtn = el("serial-skip-btn");
    const recBar = el("serial-recovery-bar");
    const confirmNextBtn = el("serial-confirm-next");
    if (startBtn) startBtn.textContent = view.startLabel;
    if (skipBtn) {
      skipBtn.hidden = !serialMachine.active;
      skipBtn.disabled = !view.canSkip;
    }
    if (recBar) {
      recBar.hidden = !view.showRecovery;
      if (confirmNextBtn) confirmNextBtn.hidden = !view.showConfirmNext;
    }
  }

  function resetSerialQueueState() {
    clearSerialTimer();
    applySerialTransition({ type: "RESET" });
    syncSerialUi();
  }

  function stopBatchSerial(silent = false) {
    clearSerialTimer();
    const wasActive = serialMachine.active;
    applySerialTransition({ type: "STOP" });
    if (wasActive) {
      try { bridge?.stopWriteMode?.(); } catch (err) { console.warn("[NFCVault:pro.stopWrite]", err); }
    }
    syncSerialUi();
    if (!silent && wasActive) {
      setStatus("serial-status", summarizeSerialQueue(serialMachine).stopSummaryText);
    }
  }

  function armCurrentSerialItem(expectedBatchId = serialMachine.batchId) {
    clearSerialTimer();
    if (!serialMachine.active || !expectedBatchId || expectedBatchId !== serialMachine.batchId) return;
    if (serialMachine.index >= serialMachine.queue.length) {
      applySerialTransition({ type: "FINISH" });
      try { bridge?.stopWriteMode?.(); } catch (err) { console.warn("[NFCVault:pro.stopWrite]", err); }
      syncSerialUi();
      const view = summarizeSerialQueue(serialMachine);
      if (view.finishedText) {
        setStatus("serial-status", view.finishedText, view.finishedLevel);
        showToast(view.finishedText, view.finishedLevel === "error");
      }
      return;
    }
    const idx = serialMachine.index;
    const val = serialMachine.queue[idx];
    const b64 = bridge?.encodeNdef?.(serialKind, val, "") || "";
    if (!b64) {
      applySerialTransition({ type: "ENCODE_FAIL" });
      setStatus("serial-status", `第 ${idx + 1} 条编码失败（${val}），请修正或点击跳过`, "error");
      syncSerialUi();
      return;
    }
    const attemptSid = `serial_${serialMachine.batchId}_${++serialAttemptSeq}`;
    applySerialTransition({ type: "ARMED", attemptSessionId: attemptSid });
    const started = typeof bridge?.startWriteModeWithGuard === "function"
      ? bridge.startWriteModeWithGuard(b64, "write", attemptSid, "")
      : bridge?.startWriteMode?.(b64, "write");
    if (!started) {
      applySerialTransition({ type: "ARM_FAIL" });
      syncSerialUi();
      setStatus("serial-status", "无法开启写入模式，请检查系统 NFC 是否开启", "error");
      return;
    }
    setStatus("serial-status", `待写入 [${idx + 1}/${serialMachine.queue.length}]：${val}（靠近下一张标签）`);
    syncSerialUi();
  }

  function handleBatchSerialTagWritten(res) {
    const resSid = String(res?.sessionId || "");
    const isSerialSid = resSid.startsWith("serial_");
    if (!serialMachine.active || serialMachine.phase !== "waiting") {
      return isSerialSid;
    }
    // Strictly require non-empty matching sessionId AND label === "write" (never accept sessionless or batch callbacks!)
    if (!resSid || resSid !== serialMachine.attemptSessionId || (res?.label && res.label !== "write")) {
      return isSerialSid;
    }
    if (!serialMachine.attemptSessionId || serialMachine.attemptConsumed) {
      return true;
    }
    const opId = res?.opId;
    if (opId !== undefined && opId !== null && String(opId) !== "") {
      const opKey = `${serialMachine.attemptSessionId}:${opId}`;
      if (serialSeenOps.has(opKey)) return true;
      serialSeenOps.add(opKey);
      if (serialSeenOps.size > 300) {
        const first = serialSeenOps.values().next().value;
        serialSeenOps.delete(first);
      }
    }

    const batchSnap = serialMachine.batchId;
    clearSerialTimer();
    const { outcome, logEntry } = applySerialTransition({ type: "WRITE_RESULT", res });

    if (logEntry) {
      const logEl = el("serial-log");
      if (logEl) {
        const row = document.createElement("div");
        row.className = "asset-row";
        row.innerHTML = `<div class="asset-meta"><strong>#${logEntry.index + 1} · ${escapeHtml(logEntry.value)}</strong><span class="micro-note">${escapeHtml(logEntry.note)}</span></div><span class="lab-badge${logEntry.isWarn ? " is-warn" : ""}">${escapeHtml(logEntry.badge)}</span>`;
        logEl.prepend(row);
      }
    }

    if (outcome === "verified") {
      syncSerialUi();
      serialNextTimer = setTimeout(() => armCurrentSerialItem(batchSnap), 260);
    } else if (outcome === "unverified") {
      try { bridge?.stopWriteMode?.(); } catch (err) { console.warn("[NFCVault:pro.stopWrite]", err); }
      syncSerialUi();
      setStatus("serial-status", `第 ${serialMachine.index + 1} 张已写入但回读未通过，已暂停！请核对后选择「确认并继续」或「重试本条」`, "error");
    } else {
      try { bridge?.stopWriteMode?.(); } catch (err) { console.warn("[NFCVault:pro.stopWrite]", err); }
      syncSerialUi();
      setStatus("serial-status", `第 ${serialMachine.index + 1} 张写入失败（${res?.message || "未写入"}），已暂停，可点击继续重试本条`, "error");
    }
    return true;
  }

  function resumeSerialFromCurrentIndex() {
    if (!hwState.nfcEnabled) return showToast("请先开启系统 NFC", true);
    if (!serialMachine.queue.length || serialMachine.index >= serialMachine.queue.length) return;
    stopWriteAndScanBeforeTools?.();
    stopLabTools?.(true);
    stopProTools(true);
    clearSerialTimer();
    const nextBatchId = `b${++serialBatchSeq}_${Date.now().toString(36)}`;
    applySerialTransition({ type: "RESUME", batchId: nextBatchId });
    armCurrentSerialItem(nextBatchId);
  }

  el("serial-lines")?.addEventListener("input", updateSerialListHint);

  el("serial-import-csv")?.addEventListener("click", () => {
    bridge?.importSerialCsv?.();
  });

  el("serial-export-csv")?.addEventListener("click", () => {
    const spec = buildSerialQueue();
    const items = spec.ok ? spec.queue : buildSerialQueueSpec({ mode: "list", linesText: el("serial-lines")?.value || "" }).queue;
    if (!items.length) {
      setStatus("serial-status", "当前清单为空，暂无可导出条目", "error");
      return;
    }
    bridge?.exportSerialCsv?.(serializeCsvBatchLines(items), `nfcvault-batch-${items.length}.csv`);
  });

  el("serial-mode-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-serial-mode]");
    if (!btn || serialMachine.active) return;
    serialMode = btn.dataset.serialMode;
    for (const b of el("serial-mode-seg").querySelectorAll("button[data-serial-mode]")) {
      const on = b.dataset.serialMode === serialMode;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    if (el("serial-pattern-wrap")) el("serial-pattern-wrap").hidden = serialMode !== "pattern";
    if (el("serial-list-wrap")) el("serial-list-wrap").hidden = serialMode !== "list";
    updateSerialListHint();
    emitHaptic?.(false);
  });

  el("serial-kind-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-serial-kind]");
    if (!btn || serialMachine.active) return;
    serialKind = btn.dataset.serialKind;
    for (const b of el("serial-kind-seg").querySelectorAll("button[data-serial-kind]")) {
      const on = b.dataset.serialKind === serialKind;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    emitHaptic?.(false);
  });

  el("serial-start-btn")?.addEventListener("click", () => {
    if (serialMachine.active) return stopBatchSerial(false);
    // Preserve unverified pause: NEVER silently wipe logs or restart from 001!
    if (serialMachine.phase === "paused_unverified") {
      const msg = `第 ${serialMachine.index + 1} 张回读未验证，请先核对后选择「确认并继续」「重试本条」或「从头开始」`;
      setStatus("serial-status", msg, "error");
      showToast(msg, true);
      return;
    }
    if (serialMachine.phase === "paused_error" && serialMachine.queue.length > 0 && serialMachine.index < serialMachine.queue.length) {
      resumeSerialFromCurrentIndex();
      return;
    }
    if (!hwState.nfcEnabled) return showToast("请先开启系统 NFC", true);
    const built = buildSerialQueue();
    if (built.error) {
      setStatus("serial-status", built.error, "error");
      return showToast(built.error, true);
    }
    if (!built.items.length) return showToast("请先填写自增模板或多行写入清单", true);
    stopWriteAndScanBeforeTools?.();
    stopLabTools?.(true);
    stopProTools(true);
    clearSerialTimer();
    const nextBatchId = `b${++serialBatchSeq}_${Date.now().toString(36)}`;
    applySerialTransition({ type: "START", items: built.items, batchId: nextBatchId });
    if (el("serial-log")) el("serial-log").replaceChildren();
    armCurrentSerialItem(nextBatchId);
  });

  el("serial-confirm-next")?.addEventListener("click", () => {
    const { outcome } = applySerialTransition({ type: "CONFIRM_NEXT" });
    if (outcome === "confirmed_next") resumeSerialFromCurrentIndex();
  });

  el("serial-retry-item")?.addEventListener("click", () => {
    const { outcome } = applySerialTransition({ type: "RETRY" });
    if (outcome === "retry") resumeSerialFromCurrentIndex();
  });

  el("serial-restart-btn")?.addEventListener("click", () => {
    if (serialMachine.active) return;
    confirmTask(
      "从头开始批量写入？",
      "将清空当前批次日志并重置进度至第 1 条。",
      "确认重置",
      () => {
        resetSerialQueueState();
        if (el("serial-log")) el("serial-log").replaceChildren();
        setStatus("serial-status", "已重置批次，可点击「开始连续写入」重新开始");
      },
      true
    );
  });

  el("serial-skip-btn")?.addEventListener("click", () => {
    if (!canSkipCurrentSerial()) return;
    clearSerialTimer();
    try { bridge?.stopWriteMode?.(); } catch (err) { console.warn("[NFCVault:pro.stopWrite]", err); }
    applySerialTransition({ type: "SKIP" });
    syncSerialUi();
    armCurrentSerialItem(serialMachine.batchId);
  });

  // =========================================================================
  // v3.1.0 C. M1 Custom Key Dictionary Manager
  // =========================================================================
  let m1DictKeys = [];
  let m1UseDefaults = true;
  let m1DefaultCount = 24;

  function loadM1Dict() {
    try {
      const raw = bridge?.getM1KeyDictJson?.();
      if (raw) {
        const parsed = JSON.parse(raw);
        m1UseDefaults = parsed.useDefaults !== false;
        m1DefaultCount = Number(parsed.defaultCount) || 24;
        m1DictKeys = Array.isArray(parsed.customKeys) ? parsed.customKeys : [];
      }
    } catch (err) {
      logError("pro.loadM1Dict", err);
    }
    renderM1Dict();
  }

  function persistM1Dict() {
    try {
      bridge?.saveM1KeyDict?.(JSON.stringify(m1DictKeys), Boolean(m1UseDefaults));
    } catch (err) {
      logError("pro.saveM1Dict", err);
    }
    renderM1Dict();
  }

  function renderM1Dict() {
    if (el("m1-use-defaults")) el("m1-use-defaults").checked = m1UseDefaults;
    if (el("m1-dict-summary")) {
      el("m1-dict-summary").textContent = `${m1UseDefaults ? `内置 ${m1DefaultCount} 组` : "仅自定义"} · 自定义 ${m1DictKeys.length} 条`;
    }
    const list = el("m1-dict-list");
    if (!list) return;
    list.replaceChildren();
    if (!m1DictKeys.length) {
      const span = document.createElement("span");
      span.className = "micro-note";
      span.textContent = "暂无已保存的自定义密钥，可手动添加或导入 .dic 文件";
      list.append(span);
      return;
    }
    for (const key of m1DictKeys) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "m1-key-chip";
      chip.title = "点击删除该密钥";
      chip.innerHTML = `<span>${escapeHtml(key)}</span><b>×</b>`;
      chip.addEventListener("click", () => {
        m1DictKeys = m1DictKeys.filter((k) => k !== key);
        persistM1Dict();
      });
      list.append(chip);
    }
  }

  el("m1-use-defaults")?.addEventListener("change", (e) => {
    m1UseDefaults = Boolean(e.target.checked);
    persistM1Dict();
  });

  el("m1-dict-add-btn")?.addEventListener("click", () => {
    const inp = el("m1-dict-add-input");
    const clean = (inp?.value || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase();
    if (clean.length !== 12) return showToast("请输入 12 位十六进制 M1 密钥（6 字节）", true);
    if (!m1DictKeys.includes(clean)) {
      m1DictKeys = [clean, ...m1DictKeys];
      persistM1Dict();
      showToast(`已保存密钥 ${clean}`, false);
    } else {
      showToast("该密钥已在自定义字典中", false);
    }
    if (inp) inp.value = "";
  });

  el("m1-dict-import")?.addEventListener("click", () => bridge?.importM1KeyDictFile?.());
  el("m1-dict-export")?.addEventListener("click", () => {
    if (!m1DictKeys.length) return showToast("当前没有可导出的自定义密钥", true);
    bridge?.exportM1KeyDictFile?.();
  });
  el("m1-dict-clear")?.addEventListener("click", () => {
    if (!m1DictKeys.length) return;
    m1DictKeys = [];
    persistM1Dict();
    showToast("已清空自定义密钥字典", false);
  });
  loadM1Dict();

  // =========================================================================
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
    if (autoSteps.length >= 10) return showToast("单张任务卡最多添加 10 步动作", true);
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
    if (!valid.length) return showToast("请至少填写一步有效动作", true);
    const title = (el("card-name")?.value || "").trim() || "组合任务测试";
    bridge?.runAutomationStepsAsync?.(JSON.stringify(valid), title);
  });

  function buildAutoTaskCard(overrideName = "") {
    const valid = collectValidAutoSteps();
    if (!valid.length) {
      showToast("请至少填写一步有效动作", true);
      return null;
    }
    const name = String(overrideName || el("card-name")?.value || "").trim() || `组合任务 (${valid.length}步)`;
    const id = "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const triggerUri = `nfcvault://auto/${id}`;
    const b64 = bridge?.encodeNdef?.("url", triggerUri, "") || "";
    if (!b64) {
      showToast("组合任务 NDEF 编码失败", true);
      return null;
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
    if (!b64) return null;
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
    if (!b64) return null;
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
    if (!b64) return null;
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
    if (!b64) return null;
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
    if (sceneKey === "print-tag") return ["tpl-3d-name", "tpl-3d-brand", "tpl-3d-color", "tpl-3d-nozzle-min"].some((id) => Boolean((el(id)?.value || "").trim()));
    return false;
  }

  return {
    stopProTools,
    buildInlineSceneCard,
    hasInlineSceneInput,
    clearToolPaneInputs,
    applySceneGridExpanded,
    getMoveMode: () => moveModeKey,
    getHomeMode: () => homeModeKey,
    getNavApp: () => navAppKey,
    getQuickLinkMode: () => qlModeKey,
    hasAutoSteps: () => collectValidAutoSteps().length > 0,
    openToolSheet,
    handleBatchSerialTagWritten,
    stopBatchSerial,
    openMultiEditorForCard,
    closeToolSheet,
    isToolSheetOpen: () => toolSheetOpen,
    switchAdvTab,
    renderReadTransitCard,
    buildTransitCardName,
    clearTransitQueryUi,
    recordStickerWrite,
    lookupStickerAsset,
    renderStickerAssets,
    refreshHceDebugUi,
  };
}
