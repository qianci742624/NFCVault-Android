/**
 * wallet.mjs — 卡包视觉状态同步、快捷模拟双层水波纹更新、刷卡联动反馈与无重建徽章刷新。
 * 替代整卡包 DOM 重建，避免布局抖动与 120Hz 动画中断跳变。
 */

import { hwState } from "./nfc.mjs";

function syncRipplePhase(container) {
  if (!container || typeof container.getAnimations !== "function") return;
  try {
    for (const a of container.getAnimations({ subtree: true })) {
      if (a.animationName === "quickWave") {
        a.startTime = 0;
      }
    }
  } catch (err) { console.warn("[NFCVault:wallet.ripple]", err); }
}

function updateBadgeRipples(badgeEl, active) {
  const wasActive = badgeEl.classList.contains("is-active");
  badgeEl.classList.toggle("is-active", active);
  if (!active) {
    badgeEl.classList.remove("is-tapped");
    for (const old of badgeEl.querySelectorAll(".quick-pulse, .quick-tap-ripple, .wallet-active-dot")) {
      old.remove();
    }
    return;
  }
  if (!badgeEl.querySelector(".quick-pulse")) {
    const pulse1 = document.createElement("span");
    pulse1.className = "quick-pulse";
    pulse1.setAttribute("aria-hidden", "true");
    const pulse2 = document.createElement("span");
    pulse2.className = "quick-pulse quick-pulse-2";
    pulse2.setAttribute("aria-hidden", "true");
    const tapRipple = document.createElement("span");
    tapRipple.className = "quick-tap-ripple";
    tapRipple.setAttribute("aria-hidden", "true");
    badgeEl.prepend(pulse1, pulse2, tapRipple);
  }
  if (!wasActive) syncRipplePhase(badgeEl);
}

/**
 * 轻量就地同步卡包中每张卡片的模拟高亮与快捷模拟按钮水波纹状态（不重建 DOM）。
 * @param {Array} cards
 * @param {{ inlineCardId?: string, focusCardId?: string|null }} [opts]
 */
export function syncWalletEmulationBadges(cards, opts = {}) {
  const stack = document.getElementById("wallet-stack");
  if (!stack) return;
  const activeHceId = hwState.activeHceId || "";
  const activeRootId = hwState.activeRootCardId || "";
  const inlineCardId = opts.inlineCardId || "";
  const focusCardId = opts.focusCardId || "";
  const transitioningMap = new Map();
  if (Array.isArray(opts.transitioningCards)) {
    for (const item of opts.transitioningCards) {
      if (item && item.id) transitioningMap.set(item.id, item.mode || "starting");
    }
  } else if (opts.transitioningCardId) {
    transitioningMap.set(opts.transitioningCardId, opts.transitioningMode || "starting");
  }
  const cardById = new Map((Array.isArray(cards) ? cards : []).map((c) => [c.id, c]));

  for (const elCard of stack.querySelectorAll(".wallet-card")) {
    const id = elCard.dataset.cardId || "";
    const card = cardById.get(id);
    const isTransitioning = Boolean(id && transitioningMap.has(id));
    const isHce = Boolean(id && id === activeHceId && !isTransitioning);
    const isRoot = Boolean(id && id === activeRootId && !isTransitioning);
    const tMode = isTransitioning ? transitioningMap.get(id) : "";
    // Show active green ripple only when settled (not mid-restore / mid-switch) and not in fullscreen
    const isInlineVisible = Boolean(
      !isTransitioning && (
        (isHce && (id === inlineCardId || id !== focusCardId)) ||
        (isRoot && id !== focusCardId)
      )
    );

    elCard.classList.toggle("is-emulating", isHce || isRoot);
    elCard.classList.toggle("is-hce-active", isHce);
    elCard.classList.toggle("is-root-active", isRoot);

    const badge = elCard.querySelector(".quick-emulate-btn, .card-wave-badge");
    if (badge) {
      updateBadgeRipples(badge, isInlineVisible);
      badge.classList.toggle("is-transitioning", isTransitioning);
      if (isTransitioning) {
        badge.dataset.transition = tMode || "starting";
      } else {
        delete badge.dataset.transition;
      }
      if (badge.classList.contains("quick-emulate-btn")) {
        badge.setAttribute("aria-pressed", String(isInlineVisible));
        if (card) {
          badge.setAttribute(
            "aria-label",
            isTransitioning
              ? (tMode === "restoring" ? `正在还原 ${card.name}` : `正在开启 ${card.name}`)
              : isInlineVisible ? `停止模拟 ${card.name}` : `模拟 ${card.name}`
          );
        }
      }
    }
  }
}

let inlineTapTimer = null;

/**
 * 非全屏刷卡感应成功时，同步触发对应卡片右上角快捷按钮的翡翠绿弹跳与涟漪反馈。
 */
export function triggerInlineTapFeedback(cardId) {
  if (!cardId) return;
  const stack = document.getElementById("wallet-stack");
  if (!stack) return;
  let targetBtn = null;
  for (const elCard of stack.querySelectorAll(".wallet-card")) {
    if (elCard.dataset.cardId === cardId) {
      targetBtn = elCard.querySelector(".quick-emulate-btn, .card-wave-badge");
      break;
    }
  }
  if (!targetBtn) return;
  targetBtn.classList.remove("is-tapped");
  void targetBtn.offsetWidth;
  targetBtn.classList.add("is-tapped");
  clearTimeout(inlineTapTimer);
  inlineTapTimer = setTimeout(() => {
    targetBtn.classList.remove("is-tapped");
  }, 1400);
}
