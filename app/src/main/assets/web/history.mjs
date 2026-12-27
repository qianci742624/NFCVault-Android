/**
 * history.mjs — 读取历史管理（隐私脱敏持久化 + 会话内内存回填）。
 * 规则：
 * - localStorage 仅持久化脱敏摘要（卡号尾号、时间、类型、芯片/协议、字节数），绝不落盘完整 UID、NDEF、载荷或 Wi-Fi 密码；
 * - 完整扫描快照仅保留在当前会话内存 Map 中，应用关闭后自动释放。
 */

import { logError } from "./storage.mjs";

export const HISTORY_LOG_KEY = "vault-scan-log-1";
export const HISTORY_ENABLED_KEY = "vault-log-enabled";
export const HISTORY_MAX_ITEMS = 50;

/**
 * 将完整 UID 脱敏为仅保留末 2 字节（4 位十六进制），例如 "04:A1:B2:C3:D4:E5:F6" -> "••:••:E5:F6"。
 */
export function maskUidTail(uid) {
  const clean = String(uid || "").trim();
  if (!clean) return "";
  const parts = clean.split(":").filter(Boolean);
  if (parts.length <= 2) return parts.join(":");
  return `••:••:${parts.slice(-2).join(":")}`;
}

/**
 * 构造可安全持久化的脱敏历史摘要对象（严格白名单字段）。
 */
export function buildPersistedHistoryEntry(info, id, time = Date.now()) {
  const uidMasked = maskUidTail(info?.uid);
  const kind = String(info?.kind || "uid");
  let summary = "";
  if (kind === "wifi") {
    // 仅保留脱敏后的类型标签，不落盘 Wi-Fi 密码或明文凭据
    summary = "Wi-Fi 配置贴纸";
  } else if (kind === "url") {
    try {
      const u = new URL(String(info?.payloadText || info?.summary || ""));
      summary = `网址 · ${u.host}`;
    } catch {
      summary = "网址链接贴纸";
    }
  } else if (kind === "text") {
    summary = "文本 / 名片贴纸";
  } else if (info?.hasNdef) {
    summary = "NDEF 数据贴纸";
  } else {
    summary = uidMasked ? `卡号尾号 ${uidMasked}` : "NFC 标签";
  }

  return {
    id,
    time,
    kind,
    uidMasked,
    summary,
    tech: String(info?.chipModel || info?.techs || ""),
    size: Number(info?.ndefSize || 0),
  };
}

/**
 * 清理旧版本可能落盘的敏感字段（完整 uid / snapshot / ndefBase64 / wifiPass / payloadText）。
 */
export function sanitizeLoadedHistory(rawList) {
  if (!Array.isArray(rawList)) return { list: [], migrated: false };
  let migrated = false;
  const list = [];
  for (const item of rawList.slice(0, HISTORY_MAX_ITEMS)) {
    if (!item || typeof item !== "object") {
      migrated = true;
      continue;
    }
    if ("snapshot" in item || "uid" in item || "ndefBase64" in item || "wifiPass" in item || "payloadText" in item) {
      migrated = true;
    }
    const uidMasked = item.uidMasked || maskUidTail(item.uid || item.snapshot?.uid);
    const kind = String(item.kind || item.snapshot?.kind || "uid");
    const safeSummary = item.uidMasked
      ? String(item.summary || "")
      : (kind === "wifi" ? "Wi-Fi 配置贴纸" : (uidMasked ? `卡号尾号 ${uidMasked}` : "NFC 标签"));
    list.push({
      id: String(item.id || `${item.time || Date.now()}-${list.length}`),
      time: Number(item.time || Date.now()),
      kind,
      uidMasked,
      summary: safeSummary,
      tech: String(item.tech || ""),
      size: Number(item.size || 0),
    });
  }
  return { list, migrated };
}

export function createHistoryStore(storage = globalThis.localStorage) {
  const sessionSnapshots = new Map();
  let entries = [];
  let enabled = true;

  try {
    enabled = storage?.getItem?.(HISTORY_ENABLED_KEY) !== "no";
  } catch (err) {
    logError("history.loadEnabled", err);
  }

  try {
    const raw = JSON.parse(storage?.getItem?.(HISTORY_LOG_KEY) || "[]");
    const { list, migrated } = sanitizeLoadedHistory(raw);
    entries = list;
    if (migrated && storage?.setItem) {
      storage.setItem(HISTORY_LOG_KEY, JSON.stringify(entries));
    }
  } catch (err) {
    logError("history.loadLog", err);
    entries = [];
  }

  function save() {
    try {
      storage?.setItem?.(HISTORY_LOG_KEY, JSON.stringify(entries));
      return true;
    } catch (err) {
      logError("history.save", err);
      return false;
    }
  }

  function record(info) {
    if (!enabled || !info) return null;
    const id = `h_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const entry = buildPersistedHistoryEntry(info, id, Date.now());
    entries = [entry, ...entries].slice(0, HISTORY_MAX_ITEMS);
    // 完整数据仅保留在当前会话内存中
    sessionSnapshots.set(id, {
      uid: info.uid || "",
      sak: info.sak || "",
      atqa: info.atqa || "",
      techs: info.techs || "",
      chipModel: info.chipModel || "",
      hasNdef: Boolean(info.hasNdef),
      ndefSize: Number(info.ndefSize || 0),
      maxSize: Number(info.maxSize || 0),
      writable: Boolean(info.writable),
      ndefBase64: info.ndefBase64 || "",
      kind: info.kind || "uid",
      summary: info.summary || "",
      payloadText: info.payloadText || "",
      wifiPass: info.wifiPass || "",
    });
    // 清理被淘汰出窗口的会话快照
    const activeIds = new Set(entries.map((e) => e.id));
    for (const key of sessionSnapshots.keys()) {
      if (!activeIds.has(key)) sessionSnapshots.delete(key);
    }
    save();
    return entry;
  }

  function getSessionSnapshot(id) {
    return sessionSnapshots.get(id) || null;
  }

  function clear() {
    entries = [];
    sessionSnapshots.clear();
    try {
      storage?.removeItem?.(HISTORY_LOG_KEY);
    } catch (err) {
      logError("history.clear", err);
    }
  }

  function setEnabled(next) {
    enabled = Boolean(next);
    try {
      storage?.setItem?.(HISTORY_ENABLED_KEY, enabled ? "yes" : "no");
    } catch (err) {
      logError("history.setEnabled", err);
    }
  }

  return {
    get entries() { return entries; },
    get enabled() { return enabled; },
    record,
    getSessionSnapshot,
    clear,
    setEnabled,
  };
}
