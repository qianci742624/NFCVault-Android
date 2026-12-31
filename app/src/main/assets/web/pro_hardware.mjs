/**
 * pro_hardware.mjs — NTAG Password/Memory/.bin, M1 Classic Dump/CUID/Dict, Raw APDU, Checkup & Root RF.
 * Unidirectional DAG Level 2 (extracted from pro_tools.mjs in v3.1.0 build 349).
 */
import { bridge } from "./nfc.mjs";
import { escapeHtml, logError } from "./storage.mjs";
import { parseStrictHexBytes } from "./app_state.mjs";

export { parseStrictHexBytes };

export function evaluateHardwareDumpCompleteness(res, unreadKey) {
  if (!res || typeof res !== "object") {
    return { complete: false, unread: 0, dumpBase64: "" };
  }
  const unread = Math.max(0, Number(res[unreadKey] || 0));
  const rawB64 = String(res.dumpBase64 || "").trim();
  const complete = Boolean(rawB64) && res.complete !== false && !res.partial && unread === 0;
  return {
    complete,
    unread,
    dumpBase64: complete ? rawB64 : "",
  };
}

export function createProHardwareController(ctx) {
  const {
    el,
    showToast,
    confirmTask,
    emitHaptic,
    setStatus,
    armProTool,
    getActiveProTool,
    lookupStickerAsset,
    makeCardShell,
    saveGeneratedCard,
    applyCustomRootRf,
  } = ctx;

  let lastM1DumpB64 = "";
  let lastM1Complete = false;
  let lastM1Uid = "";
  let lastM1Meta = null;
  let lastNtagPages = [];
  let lastNtagDumpB64 = "";
  let lastNtagComplete = false;
  let lastNtagUid = "";

  el("ntag-pwd-set-btn")?.addEventListener("click", () => {
    const newPassword = (el("ntag-pwd-new")?.value || "").trim();
    const currentPassword = (el("ntag-pwd-cur")?.value || "").trim();
    const protectRead = Boolean(el("ntag-pwd-protect-read")?.checked);
    const cleanNew = parseStrictHexBytes(newPassword);
    if (!cleanNew || cleanNew.length !== 8) {
      setStatus("ntag-pwd-status", "请输入 8 位十六进制密码（如 1234ABCD）", "error"); return;
    }
    const cleanCur = parseStrictHexBytes(currentPassword);
    if (cleanCur === null || (cleanCur && cleanCur.length !== 8)) {
      setStatus("ntag-pwd-status", "当前密码须为 8 位十六进制或留空", "error"); return;
    }
    armProTool("ntag_set_pwd", { newPassword: cleanNew, currentPassword: cleanCur, protectRead }, "ntag-pwd-status", "已就绪：请将 NTAG213/215/216 贴纸贴近手机背面写入密码保护…");
  });

  el("ntag-pwd-verify-btn")?.addEventListener("click", () => {
    const password = (el("ntag-pwd-cur")?.value || el("ntag-pwd-new")?.value || "").trim();
    const cleanPwd = parseStrictHexBytes(password);
    if (!cleanPwd || cleanPwd.length !== 8) {
      setStatus("ntag-pwd-status", "请输入要校验的 8 位十六进制密码", "error"); return;
    }
    armProTool("ntag_verify_pwd", { password: cleanPwd }, "ntag-pwd-status", "已就绪：请贴近贴纸验证硬件密码…");
  });

  el("ntag-pwd-clear-btn")?.addEventListener("click", () => {
    const currentPassword = (el("ntag-pwd-cur")?.value || el("ntag-pwd-new")?.value || "").trim();
    const cleanCur = parseStrictHexBytes(currentPassword);
    if (!cleanCur || cleanCur.length !== 8) {
      setStatus("ntag-pwd-status", "请先输入当前 8 位十六进制密码以解除保护", "error"); return;
    }
    armProTool("ntag_clear_pwd", { currentPassword: cleanCur }, "ntag-pwd-status", "已就绪：请贴近贴纸解除硬件密码保护…");
  });

  el("ntag-dump-btn")?.addEventListener("click", () => {
    const password = (el("ntag-page-pwd")?.value || "").trim();
    const cleanPwd = parseStrictHexBytes(password);
    if (cleanPwd === null || (cleanPwd && cleanPwd.length !== 8)) {
      setStatus("ntag-page-status", "读取密码须为 8 位十六进制或留空", "error"); return;
    }
    armProTool("ntag_dump", { password: cleanPwd }, "ntag-page-status", "请贴近 NTAG 贴纸读取底层内存页…");
  });

  el("ntag-write-page-btn")?.addEventListener("click", () => {
    const page = parseInt(el("ntag-write-page-num")?.value || "", 10);
    const hex = (el("ntag-write-page-hex")?.value || "").trim();
    const password = (el("ntag-page-pwd")?.value || "").trim();
    if (!Number.isInteger(page) || page < 4) {
      setStatus("ntag-page-status", "安全保护：页号必须 >= 4（禁止改写 UID/静态锁定位）", "error"); return;
    }
    const cleanHex = parseStrictHexBytes(hex);
    if (!cleanHex || cleanHex.length !== 8) {
      setStatus("ntag-page-status", "页数据必须为 4 字节（8 位十六进制，如 00 00 00 00）", "error"); return;
    }
    const cleanPwd = parseStrictHexBytes(password);
    if (cleanPwd === null || (cleanPwd && cleanPwd.length !== 8)) {
      setStatus("ntag-page-status", "写入密码须为 8 位十六进制或留空", "error"); return;
    }
    armProTool("ntag_write_page", { page, hex: cleanHex, password: cleanPwd }, "ntag-page-status", `已就绪：请贴近贴纸写入第 ${page} 页…`);
  });

  el("ntag-export-bin")?.addEventListener("click", () => {
    if (!lastNtagDumpB64 || !lastNtagComplete) {
      setStatus("ntag-page-status", "当前 NTAG 读取不完整或无可用数据，禁止导出完整 .bin 备份", "error");
      return;
    }
    const cleanUid = (lastNtagUid || "ntag").replace(/[^0-9A-Fa-f]/g, "");
    bridge?.exportNtagBin?.(lastNtagDumpB64, `NTAG-${cleanUid || "dump"}.bin`);
  });

  el("ntag-import-bin")?.addEventListener("click", () => {
    bridge?.importNtagBin?.();
  });

  el("ntag-write-bin-btn")?.addEventListener("click", () => {
    if (!lastNtagDumpB64 || !lastNtagComplete) {
      setStatus("ntag-page-status", "当前 NTAG Dump 不完整或未载入，已禁止回写以防零值覆盖目标贴纸", "error");
      return;
    }
    const password = (el("ntag-page-pwd")?.value || "").trim();
    const cleanPwd = parseStrictHexBytes(password);
    if (cleanPwd === null || (cleanPwd && cleanPwd.length !== 8)) {
      setStatus("ntag-page-status", "写入密码须为 8 位十六进制或留空", "error");
      return;
    }
    confirmTask(
      "安全回写 NTAG 用户区？",
      "仅覆盖目标贴纸第 4 页至用户区末页，自动跳过 UID、静态/动态锁定位与密码配置页，不会锁死贴纸。",
      "确认进入回写",
      () => {
        armProTool("ntag_write_dump", { dumpBase64: lastNtagDumpB64, password: cleanPwd }, "ntag-page-status", "已就绪：请将目标 NTAG 贴纸贴近手机背面安全回写用户页…");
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
    const integrity = evaluateHardwareDumpCompleteness(res, "unreadPages");
    lastNtagComplete = integrity.complete;
    lastNtagDumpB64 = integrity.dumpBase64;
    lastNtagUid = res.uid || "";
    if (el("ntag-export-bin")) el("ntag-export-bin").disabled = !lastNtagComplete;
    if (el("ntag-write-bin-btn")) el("ntag-write-bin-btn").disabled = !lastNtagComplete;
    wrap.hidden = false;
    const cntTxt = res.counter >= 0 ? ` · 硬件计数 ${res.counter} 次` : "";
    const pwdTxt = res.passwordProtected ? " · 已设密码保护" : "";
    const partialTxt = !lastNtagComplete
      ? ` · 不完整（缺失 ${integrity.unread || "部分"} 页，已禁用导出/回写）`
      : "";
    if (meta) meta.textContent = `${res.model || "NTAG"} · ${res.uid || "—"}${cntTxt}${pwdTxt}${partialTxt}`;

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
    const rawUid = (el("m1-cuid-input")?.value || "").trim();
    const clean = parseStrictHexBytes(rawUid);
    if (!clean || clean.length !== 8) { setStatus("m1-status", "CUID 0 块需要 4 字节（8 位十六进制）UID", "error"); return; }
    const formattedUid = clean.match(/.{2}/g).join(":");
    const keys = el("m1-extra-keys")?.value || "";
    armProTool("m1_write_cuid", { uid: formattedUid, keys }, "m1-status", `已就绪：请将 CUID/FUID 空白卡贴近背面写入 UID ${formattedUid}…`);
  });

  el("m1-export-mfd")?.addEventListener("click", () => {
    if (!lastM1DumpB64 || !lastM1Complete) {
      setStatus("m1-status", "当前 M1 读取不完整或未载入，禁止导出完整 .mfd 备份", "error");
      return;
    }
    const name = `M1-${(lastM1Uid || "dump").replace(/:/g, "")}.mfd`;
    bridge?.exportMfdDump?.(lastM1DumpB64, name);
  });

  el("m1-import-mfd")?.addEventListener("click", () => { bridge?.importMfdDump?.(); });

  el("m1-save-card")?.addEventListener("click", () => {
    const rawUid = lastM1Uid || (el("m1-cuid-input")?.value || "").trim();
    const cleanUid = parseStrictHexBytes(rawUid);
    if (!cleanUid || (cleanUid.length !== 8 && cleanUid.length !== 14)) {
      setStatus("m1-status", "请输入或读取有效的 4 字节（8 位）或 7 字节（14 位）M1 卡号", "error");
      return;
    }
    const formattedUid = cleanUid.match(/.{2}/g).join(":");
    const card = makeCardShell({
      name: `M1 门禁卡 · ${formattedUid.slice(-5)}`,
      kind: "uid",
      summary: `静态卡号 · ${formattedUid}`,
      payloadText: formattedUid,
      uid: formattedUid,
      sak: lastM1Meta?.sak || "08",
      atqa: lastM1Meta?.atqa || "0400",
      ats: "",
      theme: "copper",
    });
    saveGeneratedCard(card, false, "");
  });

  el("m1-write-dump-btn")?.addEventListener("click", () => {
    if (!lastM1DumpB64 || !lastM1Complete) {
      setStatus("m1-status", "当前 M1 Dump 不完整或未载入，已禁止回写以防零值覆盖目标卡", "error");
      return;
    }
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
    const integrity = evaluateHardwareDumpCompleteness(res, "unreadBlocks");
    lastM1Complete = integrity.complete;
    lastM1DumpB64 = integrity.dumpBase64;
    lastM1Uid = res.uid || "";
    lastM1Meta = { sak: res.sak || "", atqa: res.atqa || "" };
    if (lastM1Uid && el("m1-cuid-input") && !el("m1-cuid-input").value.trim()) {
      el("m1-cuid-input").value = lastM1Uid;
    }
    const expBtn = el("m1-export-mfd");
    const wrBtn = el("m1-write-dump-btn");
    if (expBtn) expBtn.disabled = !lastM1Complete;
    if (wrBtn) wrBtn.disabled = !lastM1Complete;

    const wrap = el("m1-dump-wrap");
    const pre = el("m1-dump-view");
    if (!wrap || !pre) return;
    wrap.hidden = false;
    const rfLine = [res.atqa ? `ATQA ${res.atqa}` : "", res.sak ? `SAK ${res.sak}` : ""].filter(Boolean).join(" · ");
    const partialBadge = !lastM1Complete ? ` | 不完整（缺失 ${integrity.unread || "部分"} 块，已禁用导出/回写）` : "";
    const lines = [`UID: ${res.uid || "—"}${rfLine ? ` | ${rfLine}` : ""} | 容量: ${res.size || 0} B | 已解密: ${res.unlockedSectors}/${res.sectorCount}${partialBadge}`];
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
    ndef: { protocol: "isodep", commands: "# Type 4 NDEF v2.0 握手读取 CC 文件\n00 A4 04 00 07 D2 76 00 00 85 01 01 00\n00 A4 00 0C 02 E1 03\n00 B0 00 00 0F" },
    ndef_v1: { protocol: "isodep", commands: "# Type 4 NDEF v1.0 兼容握手读取 CC 文件\n00 A4 04 00 07 D2 76 00 00 85 01 00\n00 A4 00 00 02 E1 03\n00 B0 00 00 0F" },
    pse: { protocol: "isodep", commands: "# 选择非接支付环境 PPSE (2PAY.SYS.DDF01)\n00 A4 04 00 0E 32 50 41 59 2E 53 59 53 2E 44 44 46 30 31 00" },
    ntag_ver: { protocol: "nfca", commands: "# NTAG GET_VERSION & READ_CNT & READ Page 0-3\n60\n39 02\n30 00" },
  };

  el("apdu-presets")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-apdu-preset]");
    if (!btn) return;
    const p = APDU_PRESETS[btn.dataset.apduPreset];
    if (!p) return;
    const protoEl = el("apdu-proto");
    if (protoEl) {
      protoEl.value = p.protocol;
      protoEl.dispatchEvent(new Event("change", { bubbles: true }));
    }
    if (el("apdu-script")) el("apdu-script").value = p.commands;
    emitHaptic?.(false);
  });

  el("apdu-run-btn")?.addEventListener("click", () => {
    const protocol = el("apdu-proto")?.value || "isodep";
    const commands = (el("apdu-script")?.value || "").trim();
    if (!commands) { setStatus("apdu-status", "请先输入十六进制指令或选择一个预设", "error"); return; }
    armProTool("raw_apdu", { protocol, commands }, "apdu-status", `已就绪 (${protocol.toUpperCase()})：请贴近卡片执行指令脚本…`);
  });

  function renderRawApduResult(res) {
    const out = el("apdu-output");
    if (!out) return;
    out.hidden = false;
    const lines = [`[${res.protocol}] UID: ${res.uid || "—"}`];
    for (const r of res.results || []) {
      lines.push(`>> ${r.tx}`);
      if (r.ok) lines.push(`<< ${r.rx || "(empty)"}  ${r.sw ? `SW=${r.sw}${r.swOk === false ? " (错误)" : ""} ` : ""}(${r.ms} ms)`);
      else lines.push(`!! ERROR: ${r.error} (${r.ms} ms)`);
    }
    out.textContent = lines.join("\n");
  }

  // Little-endian ATQA matching Android NfcA.atqa & NXP LA_BIT_FRAME_SDD (0x30) / LA_PLATFORM_CONFIG (0x31)
  const RF_PRESETS = {
    m1_1k:   { label: "MIFARE Classic 1K", atqa: "0400", sak: "08", ats: "" },
    m1_4k:   { label: "MIFARE Classic 4K", atqa: "0200", sak: "18", ats: "" },
    ntag215: { label: "NTAG215", atqa: "4400", sak: "00", ats: "" },
    desfire: { label: "MIFARE DESFire", atqa: "4403", sak: "20", ats: "7577810280" },
    cpu:     { label: "CPU 门禁卡", atqa: "0400", sak: "20", ats: "78807002" },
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
    const cleanUid = parseStrictHexBytes(uid);
    const atqa = parseStrictHexBytes(el("root-rf-atqa")?.value || "");
    const sak = parseStrictHexBytes(el("root-rf-sak")?.value || "");
    const ats = parseStrictHexBytes(el("root-rf-ats")?.value || "");
    if (!cleanUid || (cleanUid.length !== 8 && cleanUid.length !== 14)) {
      setStatus("root-status", "请输入 4 字节（8位）或 7 字节（14位）十六进制 UID", "error");
      return;
    }
    if (atqa === null || (atqa && atqa.length !== 4)) {
      setStatus("root-status", "ATQA 须为 2 字节（4 位十六进制，如 0400）", "error");
      return;
    }
    if (sak === null || (sak && sak.length !== 2)) {
      setStatus("root-status", "SAK 须为 1 字节（2 位十六进制，如 08）", "error");
      return;
    }
    if (ats === null || (ats && (ats.length % 2 !== 0 || ats.length > 30))) {
      setStatus("root-status", "ATS 须为偶数位十六进制（最多 15 字节）", "error");
      return;
    }
    const formattedUid = cleanUid.match(/.{2}/g).join(":");
    confirmTask(
      "应用全量射频参数？",
      `将通过无痕 mount --bind 挂载 UID=${formattedUid}${atqa ? ` · ATQA=${atqa}` : ""}${sak ? ` · SAK=${sak}` : ""}${ats ? ` · ATS=${ats}` : ""}，期间 NFC 会重启约 2 秒。`,
      "立即应用",
      () => {
        if (el("sync-full-rf") && !el("sync-full-rf").checked) {
          el("sync-full-rf").checked = true;
          bridge?.setSyncFullRf?.(true);
        }
        const ok = applyCustomRootRf?.({ uid: formattedUid, sak, atqa, ats });
        if (ok === false) {
          setStatus("root-status", "无法挂载射频参数，请检查系统 NFC 与 Root 权限", "error");
        } else {
          setStatus("root-status", "正在挂载全量射频参数…", "");
        }
      }
    );
  });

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
        assetEl.textContent = asset.syncReason === "no_payload"
          ? `「${cname}」· 原卡无可核对的 NDEF 内容`
          : asset.syncReason === "read_error"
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
    if (getActiveProTool() !== "tag_checkup") clearCheckupResult();
    armProTool("tag_checkup", {}, "checkup-status", "请将实体贴纸或门禁卡贴近手机背面，执行无损体检与魔术卡探测…");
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
    const clean = parseStrictHexBytes(inp?.value || "");
    if (!clean || clean.length !== 12) { setStatus("m1-status", "请输入 12 位十六进制 M1 密钥（6 字节）", "error"); return; }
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
    if (!m1DictKeys.length) { setStatus("m1-status", "当前没有可导出的自定义密钥", "error"); return; }
    bridge?.exportM1KeyDictFile?.();
  });
  el("m1-dict-clear")?.addEventListener("click", () => {
    if (!m1DictKeys.length) return;
    m1DictKeys = [];
    persistM1Dict();
    showToast("已清空自定义密钥字典", false);
  });
  loadM1Dict();

  function clearHardwareInputs(toolKey) {
    if (toolKey === "ntag-pwd") {
      if (el("ntag-pwd-new")) el("ntag-pwd-new").value = "";
      if (el("ntag-pwd-cur")) el("ntag-pwd-cur").value = "";
      if (el("ntag-pwd-protect-read")) el("ntag-pwd-protect-read").checked = false;
      setStatus("ntag-pwd-status", "");
      return true;
    }
    if (toolKey === "m1") {
      if (el("m1-extra-keys")) el("m1-extra-keys").value = "";
      if (el("m1-cuid-input")) el("m1-cuid-input").value = "";
      if (el("m1-write-b0")) el("m1-write-b0").checked = false;
      lastM1DumpB64 = "";
      lastM1Complete = false;
      lastM1Uid = "";
      lastM1Meta = null;
      if (el("m1-export-mfd")) el("m1-export-mfd").disabled = true;
      if (el("m1-write-dump-btn")) el("m1-write-dump-btn").disabled = true;
      if (el("m1-dump-wrap")) el("m1-dump-wrap").hidden = true;
      if (el("m1-dump-view")) el("m1-dump-view").textContent = "";
      setStatus("m1-status", "");
      return true;
    }
    return false;
  }

  function handleM1KeyDictFile(res) {
    if (!res || res.cancel) return;
    if (!res.ok) {
      setStatus("m1-status", res.message || "密钥字典操作失败", "error");
      showToast(res.message || "密钥字典操作失败", true);
      return;
    }
    if (Array.isArray(res.keys)) {
      m1DictKeys = res.keys;
      renderM1Dict();
    }
    showToast(res.message || "密钥字典已更新", false);
  }

  function handleMfdFile(res) {
    if (!res || res.cancel) return;
    if (!res.ok) {
      setStatus("m1-status", res.message || "文件操作失败", "error");
      showToast(res.message || "文件操作失败", true);
      return;
    }
    if (res.action === "import" && res.dumpBase64) {
      lastM1DumpB64 = res.dumpBase64;
      lastM1Complete = true;
      lastM1Uid = res.uid || "";
      lastM1Meta = null;
      if (el("m1-dump-wrap")) el("m1-dump-wrap").hidden = true;
      if (el("m1-dump-view")) el("m1-dump-view").textContent = "";
      if (el("m1-cuid-input") && lastM1Uid) el("m1-cuid-input").value = lastM1Uid;
      if (el("m1-export-mfd")) el("m1-export-mfd").disabled = false;
      if (el("m1-write-dump-btn")) el("m1-write-dump-btn").disabled = false;
      setStatus("m1-status", res.message, "ok");
    }
    showToast(res.message || "操作完成", false);
  }

  function handleNtagBinFile(res) {
    if (!res || res.cancel) return;
    if (!res.ok) {
      setStatus("ntag-page-status", res.message || ".bin 文件操作失败", "error");
      return;
    }
    if (res.action === "import" && res.dumpBase64) {
      lastNtagDumpB64 = res.dumpBase64;
      lastNtagComplete = true;
      lastNtagPages = [];
      lastNtagUid = "";
      if (el("ntag-pages-wrap")) el("ntag-pages-wrap").hidden = true;
      if (el("ntag-pages-list")) el("ntag-pages-list").replaceChildren();
      if (el("ntag-pages-meta")) el("ntag-pages-meta").textContent = "";
      if (el("ntag-export-bin")) el("ntag-export-bin").disabled = false;
      if (el("ntag-write-bin-btn")) el("ntag-write-bin-btn").disabled = false;
    }
    setStatus("ntag-page-status", res.message || "操作完成", "ok");
  }

  return {
    renderNtagPages,
    renderM1Result,
    renderRawApduResult,
    renderCheckupResult,
    clearCheckupResult,
    loadM1Dict,
    clearHardwareInputs,
    handleM1KeyDictFile,
    handleMfdFile,
    handleNtagBinFile,
  };
}
