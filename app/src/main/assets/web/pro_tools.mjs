/**
 * pro_tools.mjs — NFCVault X v3.0.0 专业 NFC 工具套件（方案 A 场景化整合版）：
 * - 统一底部工具抽屉 (#tool-sheet) 承载写入工坊与进阶建卡模板
 * - 极客实验室三页签 (#geek-subtabs)：Root 射频 / HCE 调试 / 底层调试
 * - 交通卡/银行卡结果卡：默认脱敏隐藏、点击眼睛查看完整明文、无底部冗余黑条
 * - 覆盖：NTAG 可逆密码、NTAG 底层页编辑、M1 & CUID 写卡、Raw APDU、多记录+AAR+蓝牙、UID 自动化、实体贴纸资产追踪、HCE 抓包与自定义 AID/APDU
 */

import { bridge, hwState, registerVaultEvents } from "./nfc.mjs";
import { logError } from "./storage.mjs";

const ASSET_TRACK_KEY = "nfcvault-sticker-assets-v1";
const UID_AUTO_KEY = "nfcvault-uid-automation-v1";

const TOOL_TITLES = {
  transit: "交通卡 / 银行卡查询",
  clone: "一碰克隆贴纸",
  "ntag-pwd": "NTAG 密码保护",
  m1: "M1 & CUID 写卡",
  maintain: "格式化 / 清空 / 锁定",
  assets: "已写贴纸资产",
  "uid-auto": "废卡 UID 自动化",
  "vcard-wifi": "电子名片 / 访客 Wi-Fi",
  "music-tpl": "音乐 / 快捷模板",
  "multi-ndef": "多记录复合卡",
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
    selectWriteWithCard,
    triggerCardLocalById,
    stopLabTools,
    emitHaptic,
    syncBackInterceptor,
  } = ctx;

  let activeProTool = "";
  let toolSheetOpen = false;
  let currentToolKey = "";
  let lastM1DumpB64 = "";
  let lastM1Uid = "";
  let lastNtagPages = [];
  let multiRecords = [
    { type: "url", value1: "", value2: "", value3: "", value4: "" },
  ];
  let apduLogs = [];
  let customApduRules = [];
  let customHceAids = [];
  let stickerAssets = loadJson(ASSET_TRACK_KEY, {});
  let uidAutoRules = loadJson(UID_AUTO_KEY, []);

  // Volatile in-memory transit/bank card snapshots (NEVER persisted to localStorage!)
  const transitViews = {
    rt: { data: null, revealed: false },
    transit: { data: null, revealed: false },
  };

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (raw) return JSON.parse(raw);
    } catch {}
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
    const prev = activeProTool;
    activeProTool = "";
    if (prev) {
      try {
        bridge?.stopProTool?.();
      } catch (err) {
        logError("pro.stop", err);
      }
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
    stopLabTools?.(true);
    stopProTools(true);
    const ok = bridge?.startProTool?.(toolName, JSON.stringify(params || {}));
    if (!ok) {
      showToast("无法启动 NFC 工具，请检查系统 NFC", true);
      return;
    }
    activeProTool = toolName;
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
      ["m1-read-btn", "m1_read", "读取 M1 扇区", "取消读取"],
      ["m1-cuid-btn", "m1_write_cuid", "写入 CUID 0块", "取消写入"],
      ["m1-write-dump-btn", "m1_write_dump", "回写整卡", "取消写入"],
      ["transit-read-btn", "transit_read", "贴卡查询", "取消查询"],
      ["apdu-run-btn", "raw_apdu", "贴卡执行脚本", "取消执行"],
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

  // -------------------------------------------------------------------------
  // 0A. Unified On-Demand Bottom Tool Sheet (#tool-sheet)
  // -------------------------------------------------------------------------
  function openToolSheet(toolKey) {
    if (!toolKey) return;
    currentToolKey = toolKey;
    toolSheetOpen = true;
    const titleEl = el("tool-sheet-title");
    if (titleEl) titleEl.textContent = TOOL_TITLES[toolKey] || "NFC 工具";

    for (const pane of document.querySelectorAll(".tool-pane")) {
      pane.hidden = pane.dataset.toolPane !== toolKey;
    }

    if (toolKey === "assets") renderStickerAssets();
    if (toolKey === "multi-ndef") renderMultiRecords();
    if (toolKey === "uid-auto") renderUidAutoRules();

    el("tool-backdrop")?.classList.add("is-open");
    el("tool-backdrop")?.setAttribute("aria-hidden", "false");
    el("tool-sheet")?.classList.add("is-open");
    el("tool-sheet")?.setAttribute("aria-hidden", "false");
    emitHaptic?.(false);
    syncBackInterceptor?.();
  }

  function closeToolSheet() {
    if (!toolSheetOpen) return;
    toolSheetOpen = false;
    currentToolKey = "";
    stopLabTools?.(true);
    stopProTools(true);
    // Scrub volatile full card numbers from dedicated transit sheet when closed
    transitViews.transit.data = null;
    transitViews.transit.revealed = false;
    el("tool-backdrop")?.classList.remove("is-open");
    el("tool-backdrop")?.setAttribute("aria-hidden", "true");
    el("tool-sheet")?.classList.remove("is-open");
    el("tool-sheet")?.setAttribute("aria-hidden", "true");
    syncBackInterceptor?.();
  }

  el("tool-backdrop")?.addEventListener("click", closeToolSheet);
  el("tool-sheet-close")?.addEventListener("click", closeToolSheet);

  // Delegate clicks on all [data-open-tool] buttons (Workshop 2x3 grid + Read create templates)
  document.addEventListener("click", (e) => {
    const trigger = e.target.closest("[data-open-tool]");
    if (!trigger) return;
    const toolKey = trigger.dataset.openTool;
    if (toolKey) openToolSheet(toolKey);
  });

  el("read-open-transit")?.addEventListener("click", () => {
    openToolSheet("transit");
    // Auto-arm transit query right when opening dedicated query sheet if NFC is on
    if (hwState.nfcEnabled && activeProTool !== "transit_read") {
      armProTool("transit_read", {}, "transit-status", "请将交通卡或芯片银行卡贴近手机背面（保持 1 秒）…");
    }
  });

  // -------------------------------------------------------------------------
  // 0B. Geek Lab 3-Subtab Switcher (#geek-subtabs inside #detail-3)
  // -------------------------------------------------------------------------
  function switchGeekTab(target) {
    const bar = el("geek-subtabs");
    if (!bar) return;
    for (const b of bar.querySelectorAll("button[data-geek-tab]")) {
      const active = b.dataset.geekTab === target;
      b.classList.toggle("is-active", active);
      b.setAttribute("aria-pressed", String(active));
    }
    for (const pane of document.querySelectorAll(".geek-subpane")) {
      pane.hidden = pane.dataset.geekPane !== target;
    }
    if (target === "hce") refreshHceDebugUi();
  }

  el("geek-subtabs")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-geek-tab]");
    if (!btn) return;
    emitHaptic?.(false);
    switchGeekTab(btn.dataset.geekTab);
  });

  // -------------------------------------------------------------------------
  // 1. Privacy-Controlled Transit / Bank Card Renderer (Default Masked + Eye Toggle)
  //    Shared between Read tab (#read-transit-card, prefix="rt") and Tool Sheet (#transit-result, prefix="transit")
  // -------------------------------------------------------------------------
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
        noteEl.textContent = res.balanceNote || "主账户余额需发卡行在线查询";
        noteEl.hidden = false;
      }
    }
    if (uidEl) {
      uidEl.textContent = revealed ? (res.uid || "—") : (res.uidMasked || res.uid || "—");
    }
    if (expEl) {
      expEl.textContent = revealed ? (res.expiry || "—") : (res.expiryMasked || res.expiry || "—");
    }
    if (eyeBtn) {
      eyeBtn.setAttribute("aria-pressed", String(revealed));
      eyeBtn.setAttribute("aria-label", revealed ? "隐藏完整卡号与隐私信息" : "显示完整卡号与隐私信息");
      const iconOff = eyeBtn.querySelector(".eye-icon-off");
      const iconOn = eyeBtn.querySelector(".eye-icon-on");
      if (iconOff) iconOff.hidden = revealed;
      if (iconOn) iconOn.hidden = !revealed;
    }
  }

  function renderTransitLogsInto(logsId, logs) {
    const logsEl = el(logsId);
    if (!logsEl) return;
    logsEl.replaceChildren();
    const arr = Array.isArray(logs) ? logs : [];
    if (arr.length === 0) {
      const empty = document.createElement("p");
      empty.className = "micro-note";
      empty.textContent = "该卡片未公开或暂无最近刷卡流水记录";
      logsEl.append(empty);
      return;
    }
    for (const log of arr) {
      const row = document.createElement("div");
      row.className = "transit-log-row";
      row.innerHTML =
        `<div><strong>${log.type}</strong><span class="micro-note">${log.time}</span></div>` +
        `<strong class="${log.isTopUp ? "amt-in" : "amt-out"}">${log.amount}</strong>`;
      logsEl.append(row);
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
  bindTransitPrivacyControls("transit");

  function renderReadTransitCard(res) {
    const box = el("read-transit-card");
    if (!box) return;
    if (!res || !res.ok) {
      transitViews.rt.data = null;
      transitViews.rt.revealed = false;
      box.hidden = true;
      return;
    }
    // Always default to masked on each new scan!
    transitViews.rt.data = res;
    transitViews.rt.revealed = false;
    box.hidden = false;
    paintTransitView("rt");
    renderTransitLogsInto("rt-logs", res.logs);
  }

  function renderSheetTransitResult(res) {
    const panel = el("transit-result");
    if (!panel) return;
    transitViews.transit.data = res;
    transitViews.transit.revealed = false;
    panel.hidden = false;
    paintTransitView("transit");
    renderTransitLogsInto("transit-logs", res.logs);
  }

  el("transit-read-btn")?.addEventListener("click", () => {
    armProTool("transit_read", {}, "transit-status", "请将交通卡或芯片银行卡贴近手机背面（保持 1 秒）…");
  });

  // -------------------------------------------------------------------------
  // 2. NTAG21x Reversible Password Protection
  // -------------------------------------------------------------------------
  el("ntag-pwd-set-btn")?.addEventListener("click", () => {
    const newPassword = (el("ntag-pwd-new")?.value || "").trim();
    const currentPassword = (el("ntag-pwd-cur")?.value || "").trim();
    const protectRead = Boolean(el("ntag-pwd-protect-read")?.checked);
    if (!/^[0-9a-fA-F]{8}$/.test(newPassword.replace(/[^0-9a-fA-F]/g, ""))) {
      return showToast("请输入 8 位十六进制密码（如 1234ABCD）", true);
    }
    armProTool(
      "ntag_set_pwd",
      { newPassword, currentPassword, protectRead },
      "ntag-pwd-status",
      "已就绪：请将 NTAG213/215/216 贴纸贴近手机背面写入密码保护…"
    );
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

  // -------------------------------------------------------------------------
  // 3. NTAG Low-Level Memory Page Editor (Inside Geek Lab -> 底层调试)
  // -------------------------------------------------------------------------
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

  function renderNtagPages(res) {
    const wrap = el("ntag-pages-wrap");
    const list = el("ntag-pages-list");
    const meta = el("ntag-pages-meta");
    if (!wrap || !list) return;
    lastNtagPages = Array.isArray(res.pages) ? res.pages : [];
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
        `<span class="hex-pg-num">P${String(row.page).padStart(3, "0")}</span>` +
        `<code class="hex-pg-bytes">${row.hex}</code>` +
        `<code class="hex-pg-ascii">${row.ascii || ""}</code>` +
        `<span class="hex-pg-tag">${row.region || ""}</span>`;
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

  // -------------------------------------------------------------------------
  // 4. MIFARE Classic (M1) Sector Read/Write, .mfd Dump & CUID Block-0 Write
  // -------------------------------------------------------------------------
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

  el("m1-import-mfd")?.addEventListener("click", () => {
    bridge?.importMfdDump?.();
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
        armProTool(
          "m1_write_dump",
          { dumpBase64: lastM1DumpB64, writeBlock0, keys },
          "m1-status",
          "已就绪：请将目标 M1 / CUID 卡贴近手机背面完成写入…"
        );
      }
    );
  });

  function renderM1Result(res) {
    lastM1DumpB64 = res.dumpBase64 || "";
    lastM1Uid = res.uid || "";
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
    const lines = [`UID: ${res.uid || "—"} | 容量: ${res.size || 0} B | 已解密扇区: ${res.unlockedSectors}/${res.sectorCount}`];
    for (const sec of res.sectors || []) {
      lines.push(`\n[扇区 ${String(sec.sector).padStart(2, "0")}] ${sec.unlocked ? `已解密 (KeyA=${sec.keyA || "-"} KeyB=${sec.keyB || "-"})` : "加密（未命中字典）"}`);
      for (const blk of sec.blocks || []) {
        lines.push(`  B${String(blk.block).padStart(2, "0")}${blk.isTrailer ? "*" : " "} ${blk.hex}`);
      }
    }
    pre.textContent = lines.join("\n");
  }

  // -------------------------------------------------------------------------
  // 5. Raw APDU / NfcA Debug Terminal (Inside Geek Lab -> 底层调试)
  // -------------------------------------------------------------------------
  const APDU_PRESETS = {
    tunion: {
      protocol: "isodep",
      commands: "# 选中交通联合 T-Union 并查余额\n00 A4 04 00 08 A0 00 00 06 32 01 01 05 00\n80 5C 00 02 04",
    },
    ndef: {
      protocol: "isodep",
      commands: "# Type 4 NDEF 握手读取 CC 文件\n00 A4 04 00 07 D2 76 00 00 85 01 01 00\n00 A4 00 0C 02 E1 03\n00 B0 00 00 0F",
    },
    pse: {
      protocol: "isodep",
      commands: "# 选择非接支付环境 PPSE (2PAY.SYS.DDF01)\n00 A4 04 00 0E 32 50 41 59 2E 53 59 53 2E 44 44 46 30 31 00",
    },
    ntag_ver: {
      protocol: "nfca",
      commands: "# NTAG GET_VERSION & READ_CNT & READ Page 0-3\n60\n39 02\n30 00",
    },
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
      if (r.ok) {
        lines.push(`<< ${r.rx || "(empty)"}  ${r.sw ? `SW=${r.sw} ` : ""}(${r.ms} ms)`);
      } else {
        lines.push(`!! ERROR: ${r.error} (${r.ms} ms)`);
      }
    }
    out.textContent = lines.join("\n");
  }

  // -------------------------------------------------------------------------
  // 6. Multi-Record Composite NDEF + AAR + Bluetooth OOB Composer
  // -------------------------------------------------------------------------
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
      }[rec.type] || "内容";

      const i1 = document.createElement("input");
      i1.type = "text";
      i1.placeholder = p1;
      i1.value = rec.value1 || "";
      i1.addEventListener("input", () => { multiRecords[idx].value1 = i1.value; });
      card.append(i1);

      if (["wifi", "bluetooth", "sms", "mailto"].includes(rec.type)) {
        const i2 = document.createElement("input");
        i2.type = "text";
        i2.placeholder = rec.type === "wifi"
          ? "Wi-Fi 密码（开放网络留空）"
          : rec.type === "bluetooth"
            ? "蓝牙设备名称（可选，如 Marshall）"
            : rec.type === "sms"
              ? "短信正文（可选）"
              : "邮件主题（可选）";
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
    return {
      id: "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name,
      kind: valid.length === 1 && !aar && valid[0].type === "url" ? "url" : "raw",
      summary: summaryParts.join(" · "),
      payloadText: valid[0]?.value1?.trim() || aar,
      wifiPass: valid.find((r) => r.type === "wifi")?.value2 || "",
      ndefBase64: b64,
      uid: "",
      sak: "",
      atqa: "",
      ats: "",
      theme: "indigo",
      pattern: rootEl.dataset.defaultCardPattern || "chevron",
      bgImage: "",
      bgStyle: null,
      hideInfo: false,
      useCount: 0,
      lastUsedAt: 0,
      pinned: false,
      createdAt: Date.now(),
    };
  }

  el("multi-save-btn")?.addEventListener("click", () => {
    const card = buildCompositeCardObject();
    if (!card) return;
    const ok = commitCards((draft) => {
      draft.unshift(card);
      return draft;
    });
    if (!ok) return;
    renderWallet();
    renderWriteSources();
    closeToolSheet();
    showToast(`已将复合卡「${card.name}」存入卡包`, false);
  });

  el("multi-write-btn")?.addEventListener("click", () => {
    const card = buildCompositeCardObject();
    if (!card) return;
    const ok = commitCards((draft) => {
      draft.unshift(card);
      return draft;
    });
    if (!ok) return;
    renderWallet();
    closeToolSheet();
    selectWriteWithCard(card.id);
    showToast(`已创建复合卡「${card.name}」，贴近贴纸即可写入`, false);
  });

  // -------------------------------------------------------------------------
  // 7. Old Card UID Mini-Automation
  // -------------------------------------------------------------------------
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
      info.innerHTML = `<strong>${rule.label || rule.uid}</strong><span class="micro-note">UID ${rule.uid} → ${rule.actionSummary}</span>`;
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
    armProTool(
      "uid_auto",
      {},
      "uid-auto-status",
      "UID 自动化监听已开启：贴近已绑定废卡立即执行动作（未绑定卡片会自动填入上方 UID 栏）"
    );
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

  // -------------------------------------------------------------------------
  // 8. Physical Sticker Asset Tracking & One-Tap Sync
  // -------------------------------------------------------------------------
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

  function lookupStickerAsset(tagUid) {
    const uid = normalizeUid(tagUid);
    if (!uid) return null;
    const rec = stickerAssets[uid];
    if (!rec) return null;
    const card = getCards().find((c) => c.id === rec.cardId) || null;
    const outOfSync = Boolean(card && card.ndefBase64 && simpleHash(card.ndefBase64) !== rec.ndefHash);
    return { ...rec, card, outOfSync };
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
      const badgeHtml = !card
        ? `<span class="lab-badge is-warn">原卡已删</span>`
        : outOfSync
          ? `<span class="lab-badge is-warn">待同步</span>`
          : `<span class="lab-badge">已同步</span>`;
      meta.innerHTML =
        `<div class="asset-title-line"><strong>${card?.name || rec.cardName}</strong>${badgeHtml}</div>` +
        `<span class="micro-note">贴纸 UID ${rec.tagUid} · ${fmtShortTime(rec.writtenAt)}</span>`;

      const actions = document.createElement("div");
      actions.className = "asset-actions";
      if (card?.ndefBase64 && outOfSync) {
        const syncBtn = document.createElement("button");
        syncBtn.type = "button";
        syncBtn.className = "mini-action accent-action";
        syncBtn.textContent = "一键同步";
        syncBtn.addEventListener("click", () => {
          closeToolSheet();
          selectWriteWithCard(card.id);
          showToast(`已选中「${card.name}」，贴近 UID ${rec.tagUid} 即可覆盖同步`, false);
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

  // -------------------------------------------------------------------------
  // 9. HCE Live APDU Sniffer, Custom APDU Responder Rules & Custom AIDs
  // -------------------------------------------------------------------------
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
        `<strong>${rule.label || "自定义规则"}</strong>` +
        `<span class="micro-note">RX ${rule.matchPrefix}* → TX ${rule.responseHex}</span>`;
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
    try {
      apduLogs = JSON.parse(bridge?.getHceApduLogs?.() || "[]");
    } catch { apduLogs = []; }
    try {
      customApduRules = JSON.parse(bridge?.getCustomApduRules?.() || "[]");
    } catch { customApduRules = []; }
    try {
      customHceAids = JSON.parse(bridge?.getCustomHceAids?.() || "[]");
    } catch { customHceAids = []; }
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

  // -------------------------------------------------------------------------
  // 10. Root Full RF Parameters (UID + ATQA + SAK + ATS) & Presets
  // -------------------------------------------------------------------------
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

  // -------------------------------------------------------------------------
  // Native Event Receivers
  // -------------------------------------------------------------------------
  registerVaultEvents({
    onProToolResult(res) {
      const tool = res?.tool || activeProTool;
      activeProTool = "";
      syncProButtons();
      const ok = Boolean(res?.ok);
      const msg = res?.message || (ok ? "操作成功" : "操作失败");

      // Transit / Bank card query: NO bottom black toast on success; cleanly hide status text & show result card!
      if (tool === "transit_read") {
        if (ok) {
          setStatus("transit-status", "");
          renderSheetTransitResult(res);
        } else {
          setStatus("transit-status", msg, "error");
        }
        return;
      }

      if (tool === "ntag_set_pwd" || tool === "ntag_clear_pwd" || tool === "ntag_verify_pwd") {
        setStatus("ntag-pwd-status", msg, ok ? "ok" : "error");
      } else if (tool === "ntag_dump") {
        setStatus("ntag-page-status", msg, ok ? "ok" : "error");
        if (ok) renderNtagPages(res);
      } else if (tool === "ntag_write_page") {
        setStatus("ntag-page-status", msg, ok ? "ok" : "error");
      } else if (tool === "m1_read") {
        setStatus("m1-status", msg, ok ? "ok" : "error");
        if (ok) renderM1Result(res);
      } else if (tool === "m1_write_cuid" || tool === "m1_write_dump") {
        setStatus("m1-status", msg, ok ? "ok" : "error");
      } else if (tool === "raw_apdu") {
        setStatus("apdu-status", msg, ok ? "ok" : "error");
        if (ok) renderRawApduResult(res);
      }
      if (!ok) showToast(msg, true);
    },

    onUidAutoTag(info) {
      handleUidAutoTag(info);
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

  return {
    stopProTools,
    openToolSheet,
    closeToolSheet,
    isToolSheetOpen: () => toolSheetOpen,
    switchGeekTab,
    renderReadTransitCard,
    recordStickerWrite,
    lookupStickerAsset,
    renderStickerAssets,
    refreshHceDebugUi,
  };
}
