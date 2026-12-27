/**
 * storage.mjs — 卡片持久化、事务性保存与失败回滚、背景图引用计数安全删除、错误日志。
 */

export const STORAGE_KEY_CARDS = "nfcvault-cards";
export const SETTINGS_KEY = "nfcvault-settings-v1";

export function logError(scope, err) {
  console.error(`[NFCVault:${scope}]`, err);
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
