/**
 * storage.mjs — 卡片持久化、事务性保存与失败回滚、背景图引用计数安全删除、错误日志。
 */

export const STORAGE_KEY_CARDS = "nfcvault-cards";
export const SETTINGS_KEY = "nfcvault-settings-v1";

export function logError(scope, err) {
  console.error(`[NFCVault:${scope}]`, err);
}

/**
 * 统一 HTML 实体转义（& < > " '），供所有需要模板拼接的视图复用，防止 HTML 注入。
 */
export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * 统一 hideInfo 字段：兼容旧版可能存在的 hideDetails，读取后归一化为 hideInfo。
 */
export function normalizeCardPrivacy(card) {
  if (!card || typeof card !== "object") return card;
  if (card.hideInfo === undefined && card.hideDetails !== undefined) {
    card.hideInfo = Boolean(card.hideDetails);
  } else {
    card.hideInfo = Boolean(card.hideInfo);
  }
  if ("hideDetails" in card) {
    delete card.hideDetails;
  }
  return card;
}

export function cloneCards(list) {
  return JSON.parse(JSON.stringify(Array.isArray(list) ? list : []));
}

/**
 * 判断某张背景图是否仍被任意卡片引用。
 */
export function isImageReferenced(fileName, cardsList) {
  if (!fileName) return false;
  return Array.isArray(cardsList) && cardsList.some((c) => c && c.bgImage === fileName);
}

/**
 * 仅在没有任何卡片引用该图片时才触发原生删除。
 */
export function deleteImageIfUnused(fileName, cardsList, deleteFn) {
  if (!fileName || typeof deleteFn !== "function") return false;
  if (isImageReferenced(fileName, cardsList)) return false;
  try {
    deleteFn(fileName);
    return true;
  } catch (err) {
    logError("deleteImageIfUnused", err);
    return false;
  }
}

/**
 * 底层持久化写入：严格检查原生 saveCardsJson 返回值（禁止吞掉 false/异常）。
 */
export function persistCardsRaw(cardsList, bridge = globalThis.window?.NFCVault) {
  const json = JSON.stringify(cardsList);
  try {
    if (bridge && typeof bridge.saveCardsJson === "function") {
      return bridge.saveCardsJson(json) === true;
    }
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY_CARDS, json);
      return true;
    }
    return false;
  } catch (err) {
    logError("persistCardsRaw", err);
    return false;
  }
}

/**
 * 事务性修改并保存卡片数组：
 * 1. 保存前深拷贝快照；
 * 2. 执行 mutator(draft) 产出新数组；
 * 3. 调用 persistFn(next)；
 * 4. 若保存失败，保持原 cards 不变并触发 onFail 提示，绝不删除旧背景图或显示成功；
 * 5. 若保存成功，再安全清理不再被任何卡片引用的旧背景图。
 */
export function commitCardsTransaction({
  currentCards,
  mutate,
  persistFn,
  deleteImageFn,
  candidateImagesToClean = [],
}) {
  const snapshot = cloneCards(currentCards);
  const draft = cloneCards(currentCards);
  const mutated = mutate(draft);
  const nextCards = Array.isArray(mutated) ? mutated : draft;
  for (const c of nextCards) normalizeCardPrivacy(c);

  const ok = Boolean(persistFn(nextCards));
  if (!ok) {
    return { ok: false, cards: snapshot, cleanedImages: [] };
  }

  const cleanedImages = [];
  const uniqueCandidates = [...new Set(candidateImagesToClean.filter(Boolean))];
  for (const img of uniqueCandidates) {
    if (deleteImageIfUnused(img, nextCards, deleteImageFn)) {
      cleanedImages.push(img);
    }
  }
  return { ok: true, cards: nextCards, cleanedImages };
}


/**
 * 严格解析本地卡库 JSON：
 * - 区分「首次使用 / 空字符串 / 明确空数组 []」与「有数据但解析失败 / 非数组」；
 * - 读取异常时绝不视为空库，保留原始 rawBackup 供只读保护排查。
 */
export function parseStoredCardsJson(raw, { allowMissing = false } = {}) {
  if (raw === null || raw === undefined) {
    if (allowMissing) {
      return { ok: true, cards: [], isEmpty: true, rawBackup: "", error: "" };
    }
    return {
      ok: false,
      cards: [],
      isEmpty: false,
      rawBackup: "",
      error: "卡库读取结果为空",
    };
  }
  const text = String(raw);
  const trimmed = text.trim();
  if (!trimmed) {
    return {
      ok: false,
      cards: [],
      isEmpty: false,
      rawBackup: text,
      error: "卡库文件为空或仅含空白字符",
    };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      return {
        ok: false,
        cards: [],
        isEmpty: false,
        rawBackup: text,
        error: "卡库格式异常（根节点不是数组）",
      };
    }
    const seenIds = new Set();
    const normalized = [];
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return {
          ok: false,
          cards: [],
          isEmpty: false,
          rawBackup: text,
          error: `卡库第 ${i + 1} 项数据损坏（非对象）`,
        };
      }
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!id) {
        return {
          ok: false,
          cards: [],
          isEmpty: false,
          rawBackup: text,
          error: `卡库第 ${i + 1} 项缺少有效卡片 ID`,
        };
      }
      if (seenIds.has(id)) {
        return {
          ok: false,
          cards: [],
          isEmpty: false,
          rawBackup: text,
          error: `卡库存在重复卡片 ID（${id}）`,
        };
      }
      seenIds.add(id);
      normalized.push(normalizeCardPrivacy(item));
    }
    return {
      ok: true,
      cards: normalized,
      isEmpty: normalized.length === 0,
      rawBackup: "",
      error: "",
    };
  } catch (err) {
    return {
      ok: false,
      cards: [],
      isEmpty: false,
      rawBackup: text,
      error: err?.message || "卡库 JSON 解析失败",
    };
  }
}

/**
 * 编码结果保存前硬校验：非纯 UID 卡若 NDEF 编码为空，严禁落盘为空壳卡。
 */
export function validateCardEncoding(card) {
  if (!card || typeof card !== "object") {
    return { ok: false, error: "卡片数据无效，已阻止保存" };
  }
  if (card.kind === "uid") {
    if (!String(card.uid || "").trim()) {
      return { ok: false, error: "纯 UID 卡需要有效卡号，已阻止保存" };
    }
    return { ok: true, error: "" };
  }
  if (!String(card.ndefBase64 || "").trim()) {
    return { ok: false, error: "NDEF 编码失败或内容为空，已阻止保存" };
  }
  return { ok: true, error: "" };
}

/**
 * 写入前校验目标贴纸（UID / 容量 / 只读状态）与会话快照是否一致。
 * 返回空字符串表示通过；返回错误文案表示应立即中止写入、不覆盖原贴纸。
 */
export function validateTargetTagSnapshot(liveTag, expectedSnapshot) {
  if (!expectedSnapshot || typeof expectedSnapshot !== "object") return "";
  const normUid = (v) => String(v || "").replace(/[:\s-]/g, "").toUpperCase();
  const expUid = String(expectedSnapshot.uid || "").trim();
  const liveUid = String(liveTag?.uid || "").trim();
  if (expUid && normUid(expUid) !== normUid(liveUid)) {
    return `目标贴纸 UID 不一致（预期 ${expUid}，当前 ${liveUid || "未知"}），已中止写入以防误覆盖`;
  }
  const expMax = Number(expectedSnapshot.maxSize) || 0;
  const liveMax = Number(liveTag?.maxSize) || 0;
  if (expMax > 0 && liveMax > 0 && expMax !== liveMax) {
    return `目标贴纸容量与会话快照不一致（预期 ${expMax} B，当前 ${liveMax} B），已中止写入以防误覆盖`;
  }
  if (typeof expectedSnapshot.writable === "boolean" && typeof liveTag?.writable === "boolean") {
    if (expectedSnapshot.writable !== liveTag.writable) {
      const expTxt = expectedSnapshot.writable ? "可写" : "只读";
      const curTxt = liveTag.writable ? "可写" : "只读";
      return `目标贴纸只读状态与会话快照不一致（预期${expTxt}，当前${curTxt}），已中止写入以防误覆盖`;
    }
  }
  return "";
}

/**
 * 写入会话状态机：
 * - 会话开启时冻结目标卡片快照（sessionId / sourceId / label / ndefBase64 / targetSnapshot）；
 * - 写入进行中锁定卡片切换；
 * - 回调按 sessionId 与冻结快照归属，杜绝「实写 A、显 B」。
 */
export function createWriteSessionController() {
  let seq = 0;
  let active = null;
  let settling = null;
  let settlingTimer = 0;
  const seenOps = new Set();

  function clearSettlingTimer() {
    if (settlingTimer) {
      clearTimeout(settlingTimer);
      settlingTimer = 0;
    }
  }

  return {
    getActive() {
      return active;
    },
    getSettling() {
      return settling;
    },
    isLocked() {
      return Boolean(active);
    },
    isSettling() {
      return Boolean(settling);
    },
    isBusy() {
      return Boolean(active || settling);
    },
    start({ sourceId = "", label = "", ndefBase64 = "", operation = "batch", targetSnapshot = null }, startNativeFn) {
      if (active) {
        return { ok: false, reason: "locked", active };
      }
      if (settling) {
        return { ok: false, reason: "settling", active: settling };
      }
      if (!ndefBase64) {
        return { ok: false, reason: "empty", active: null };
      }
      const snapshot = Object.freeze({
        sessionId: `ws_${++seq}_${Date.now().toString(36)}`,
        sourceId: String(sourceId || ""),
        label: String(label || ""),
        ndefBase64: String(ndefBase64),
        operation: String(operation || "batch"),
        targetSnapshot: targetSnapshot ? Object.freeze({ ...targetSnapshot }) : null,
      });
      active = snapshot;
      let started = false;
      try {
        started = Boolean(startNativeFn(snapshot));
      } catch (err) {
        logError("writeSession.start", err);
        started = false;
      }
      if (!started) {
        active = null;
        return { ok: false, reason: "native_failed", active: null };
      }
      return { ok: true, session: snapshot };
    },
    markHardwareIdle(onTimeout = null, timeoutMs = 6000) {
      if (active) {
        const moved = active;
        settling = moved;
        active = null;
        clearSettlingTimer();
        if (timeoutMs > 0) {
          settlingTimer = setTimeout(() => {
            settlingTimer = 0;
            if (settling && settling.sessionId === moved.sessionId) {
              const expired = settling;
              settling = null;
              if (typeof onTimeout === "function") onTimeout(expired);
            }
          }, timeoutMs);
        }
      }
    },
    resolveCallback(res) {
      const resSid = String(res?.sessionId || "");
      const resLabel = String(res?.label || "");
      let target = null;
      let fromSettling = false;
      // Strict non-empty sessionId ownership check: untagged callbacks NEVER claim guarded sessions!
      if (!resSid) {
        return { matched: false, stale: true, duplicate: false, session: null };
      }
      if (active && resSid === active.sessionId) {
        target = active;
      } else if (settling && resSid === settling.sessionId) {
        target = settling;
        fromSettling = true;
      } else {
        return { matched: false, stale: true, duplicate: false, session: null };
      }
      if (resLabel && target.operation && resLabel !== target.operation) {
        return { matched: false, stale: true, duplicate: false, session: null };
      }
      const opId = res?.opId;
      if (opId !== undefined && opId !== null && String(opId) !== "") {
        const key = `${target.sessionId}:${opId}`;
        if (seenOps.has(key)) {
          return { matched: false, stale: false, duplicate: true, session: target };
        }
        seenOps.add(key);
        if (seenOps.size > 200) {
          const first = seenOps.values().next().value;
          seenOps.delete(first);
        }
      }
      if (fromSettling) {
        clearSettlingTimer();
        settling = null;
      }
      return { matched: true, stale: false, duplicate: false, session: target, fromSettling };
    },
    stop() {
      clearSettlingTimer();
      active = null;
      settling = null;
    },
  };
}

/**
 * 在事务成功保存后，安全清理临时上传但未采用的背景图及旧背景图。
 */
export function cleanupOrphanBgImages({ candidateFiles, cards, deleteFn }) {
  const unique = [...new Set((candidateFiles || []).filter(Boolean))];
  const removed = [];
  for (const f of unique) {
    if (deleteImageIfUnused(f, cards, deleteFn)) {
      removed.push(f);
    }
  }
  return removed;
}

export function isScopedUnavailableInfo(info) {
  return Boolean(
    info && (info.mode || info.writeSessionId || info.proSessionId || info.scanSessionId)
  );
}

/**
 * Checks whether an onReaderUnavailable payload applies to a controller's active session.
 * Rejects stale payloads carrying a session ID when the controller is idle or owns a different ID.
 */
export function matchesUnavailableScope(
  info,
  { modes = [], sessionKey = "", activeSessionId = "", requireActiveWhenModeOnly = false } = {}
) {
  if (!isScopedUnavailableInfo(info)) return true;
  if (info.mode && modes.length > 0 && !modes.includes(info.mode)) return false;
  if (sessionKey) {
    const incomingSid = String(info[sessionKey] || "");
    if (incomingSid) {
      return Boolean(activeSessionId) && incomingSid === activeSessionId;
    }
    if (requireActiveWhenModeOnly && !activeSessionId) return false;
  }
  return true;
}

/**
 * 统一 localStorage 安全读写封装（避免各模块重复 try/catch 样板代码）。
 */
export function readLocalPref(key, fallback = "", storage = globalThis.localStorage) {
  try {
    if (!storage || typeof storage.getItem !== "function") return fallback;
    const val = storage.getItem(key);
    return val === null || val === undefined ? fallback : val;
  } catch (err) {
    logError(`pref.read.${key}`, err);
    return fallback;
  }
}

export function writeLocalPref(key, value, storage = globalThis.localStorage) {
  try {
    if (!storage || typeof storage.setItem !== "function") return false;
    storage.setItem(key, String(value));
    return true;
  } catch (err) {
    logError(`pref.write.${key}`, err);
    return false;
  }
}

export function readJsonPref(key, fallback = null, storage = globalThis.localStorage) {
  const raw = readLocalPref(key, "", storage);
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch (err) {
    logError(`pref.parse.${key}`, err);
    return fallback;
  }
}

export function writeJsonPref(key, value, storage = globalThis.localStorage) {
  try {
    return writeLocalPref(key, JSON.stringify(value), storage);
  } catch (err) {
    logError(`pref.stringify.${key}`, err);
    return false;
  }
}

/**
 * 统一三态状态栏文案更新（"" | "ok" | "error"）。
 */
export function setStatusLine(node, text, state = "") {
  if (!node) return;
  const msg = String(text || "");
  node.textContent = msg;
  node.dataset.state = state;
  node.classList.toggle("is-error", state === "error");
  node.classList.toggle("is-ok", state === "ok");
  node.hidden = !msg;
}

/**
 * 统一二态表单状态文案更新（普通 / 错误）。
 */
export function setBinaryStatus(node, msg, isError = false) {
  if (!node) return;
  node.textContent = String(msg || "");
  node.dataset.error = String(Boolean(isError));
}
