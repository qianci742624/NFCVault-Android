/**
 * history.mjs — 读取历史管理（脱敏摘要展示 + 本机私有目录轻量持久化回填）。
 * 规则：
 * - HISTORY_LOG_KEY 仅存脱敏摘要（卡号尾号、时间、类型、芯片/协议、字节数），列表默认脱敏展示；
 * - HISTORY_SNAPSHOTS_KEY 仅在应用私有本地存储持久化普通 NFC 标签（非银行卡/交通卡）的回填快照，重启后仍可一键回填；
 * - 银行卡 / 交通卡信息（transitInfo）绝不写入本地持久化快照。
 */

import { logError } from "./storage.mjs";

export const HISTORY_LOG_KEY = "vault-scan-log-1";
export const HISTORY_SNAPSHOTS_KEY = "vault-scan-snapshots-v1";
export const HISTORY_ENABLED_KEY = "vault-log-enabled";
export const HISTORY_MAX_ITEMS = 50;
export const HISTORY_SNAPSHOT_MAX = 30;
const MAX_SINGLE_SNAPSHOT_CHARS = 16384;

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
    summary = "Wi-Fi 配置标签";
  } else if (kind === "url") {
    try {
      const u = new URL(String(info?.payloadText || info?.summary || ""));
      summary = `网址 · ${u.host}`;
    } catch {
      summary = "网址链接标签";
    }
  } else if (kind === "text") {
    summary = "文本 / 名片标签";
  } else if (info?.hasNdef) {
    summary = "NDEF 数据标签";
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
 * 清理旧版本可能混入摘要表的敏感字段（完整 uid / snapshot / ndefBase64 / wifiPass / payloadText）。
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
      : (kind === "wifi" ? "Wi-Fi 配置标签" : (uidMasked ? `卡号尾号 ${uidMasked}` : "NFC 标签"));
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

function buildRefillSnapshot(info) {
  return {
    uid: String(info?.uid || ""),
    sak: String(info?.sak || ""),
    atqa: String(info?.atqa || ""),
    techs: String(info?.techs || ""),
    chipModel: String(info?.chipModel || ""),
    hasNdef: Boolean(info?.hasNdef),
    ndefSize: Number(info?.ndefSize || 0),
    maxSize: Number(info?.maxSize || 0),
    writable: Boolean(info?.writable),
    canMakeReadOnly: Boolean(info?.canMakeReadOnly),
    ndefBase64: String(info?.ndefBase64 || ""),
    kind: String(info?.kind || "uid"),
    summary: String(info?.summary || ""),
    payloadText: String(info?.payloadText || ""),
    wifiPass: String(info?.wifiPass || ""),
  };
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

  // Hydrate persisted refill snapshots for existing entries (normal NFC tags only)
  try {
    const rawSnaps = JSON.parse(storage?.getItem?.(HISTORY_SNAPSHOTS_KEY) || "{}");
    if (rawSnaps && typeof rawSnaps === "object" && !Array.isArray(rawSnaps)) {
      const validIds = new Set(entries.map((e) => e.id));
      let pruned = false;
      for (const [id, snap] of Object.entries(rawSnaps)) {
        if (!validIds.has(id) || !snap || typeof snap !== "object" || snap.transitInfo) {
          pruned = true;
          continue;
        }
        sessionSnapshots.set(id, buildRefillSnapshot(snap));
      }
      if (pruned) saveSnapshots();
    }
  } catch (err) {
    logError("history.loadSnapshots", err);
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

  function saveSnapshots() {
    try {
      const out = {};
      let kept = 0;
      for (const entry of entries) {
        if (kept >= HISTORY_SNAPSHOT_MAX) break;
        const snap = sessionSnapshots.get(entry.id);
        if (!snap || snap._memoryOnly) continue;
        const serialized = JSON.stringify(snap);
        if (serialized.length > MAX_SINGLE_SNAPSHOT_CHARS) continue;
        out[entry.id] = snap;
        kept += 1;
      }
      storage?.setItem?.(HISTORY_SNAPSHOTS_KEY, JSON.stringify(out));
      return true;
    } catch (err) {
      logError("history.saveSnapshots", err);
      return false;
    }
  }

  function record(info) {
    if (!enabled || !info) return null;
    const id = `h_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const entry = buildPersistedHistoryEntry(info, id, Date.now());
    entries = [entry, ...entries].slice(0, HISTORY_MAX_ITEMS);

    const isSensitiveFinancial = Boolean(info?.transitInfo?.ok);
    const snap = buildRefillSnapshot(info);
    if (isSensitiveFinancial) {
      // Bank / transit cards stay strictly in-memory and never touch localStorage
      Object.defineProperty(snap, "_memoryOnly", { value: true, enumerable: false });
    }
    sessionSnapshots.set(id, snap);

    const activeIds = new Set(entries.map((e) => e.id));
    for (const key of sessionSnapshots.keys()) {
      if (!activeIds.has(key)) sessionSnapshots.delete(key);
    }
    save();
    saveSnapshots();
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
      storage?.removeItem?.(HISTORY_SNAPSHOTS_KEY);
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
