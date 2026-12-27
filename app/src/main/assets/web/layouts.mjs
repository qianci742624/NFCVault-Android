// NFCVault X — Wallet layout switcher (stack / list / grid) with FLIP animation

export const VALID_LAYOUTS = Object.freeze(["stack", "list", "grid"]);
export const LAYOUT_STORAGE_KEY = "wallet-view";

export function normalizeLayoutMode(value) {
  return VALID_LAYOUTS.includes(value) ? value : "stack";
}

/**
 * Pure helper for 2D grid / 1D list / stack drag-to-reorder:
 * returns the slot index whose (x, y) is closest to (slots[fromIndex].x + dx, slots[fromIndex].y + dy).
 */
export function computeNearestSlotIndex(slots, fromIndex, dx, dy) {
  if (!Array.isArray(slots) || !slots.length) return fromIndex;
  const at = slots[fromIndex];
  if (!at) return fromIndex;
  let nextIdx = fromIndex;
  let closest = Infinity;
  for (let i = 0; i < slots.length; i++) {
    const { x, y } = slots[i];
    const d = (x - at.x - dx) ** 2 + (y - at.y - dy) ** 2;
    if (d < closest) {
      closest = d;
      nextIdx = i;
    }
  }
  return nextIdx;
}

export function setupLayouts(tick = () => {}) {
  const root = document.documentElement;
  const stack = document.querySelector("#wallet-stack");
  const bar = document.querySelector("#layout-bar");
  if (!stack || !bar) {
    return {
      finish() {},
      take() { return null; },
      getMode() { return normalizeLayoutMode(root.dataset.layout); },
    };
  }

  const running = new Map();
  const ease = "cubic-bezier(.2,.8,.15,1)";
  const enabled = () => root.dataset.motion !== "off" && typeof bar.animate === "function";

  function finish() {
    for (const animation of running.values()) {
      try { animation.cancel(); } catch {}
    }
    running.clear();
  }

  function update(rawMode, animate = false) {
    const mode = normalizeLayoutMode(rawMode);
    if (root.dataset.layout === mode || stack.classList.contains("is-dragging-active")) return;

    const cards = Array.from(stack.children);
    const oldRects = animate && enabled() ? cards.map((c) => c.getBoundingClientRect()) : null;

    finish();
    root.dataset.layout = mode;
    bar.style.setProperty("--slot", String(VALID_LAYOUTS.indexOf(mode)));
    for (const btn of bar.children) {
      btn.setAttribute("aria-pressed", String(btn.dataset.view === mode));
    }

    if (!animate) return;
    try { tick(); } catch {}
    try { localStorage.setItem(LAYOUT_STORAGE_KEY, mode); } catch {}
    if (!oldRects) return;

    const newRects = cards.map((c) => c.getBoundingClientRect());
    const vh = window.innerHeight || 900;
    cards.forEach((c, i) => {
      const a = oldRects[i];
      const b = newRects[i];
      if (!a || !b || !a.width || !b.width || !a.height || !b.height) return;
      if (Math.min(a.top, b.top) > vh || Math.max(a.bottom, b.bottom) < 0) return;
      const dx = a.left - b.left + (a.width - b.width) / 2;
      const dy = a.top - b.top + (a.height - b.height) / 2;
      const anim = c.animate(
        [
          { transform: `translate3d(${dx}px,${dy}px,0) scale(${a.width / b.width},${a.height / b.height})` },
          { transform: "translate3d(0,0,0) scale(1,1)" },
        ],
        { duration: 320 + Math.min(i, 6) * 9, easing: ease }
      );
      running.set(c, anim);
      anim.onfinish = () => {
        if (running.get(c) === anim) running.delete(c);
      };
      anim.oncancel = () => {
        if (running.get(c) === anim) running.delete(c);
      };
    });
  }

  let pref = null;
  try { pref = localStorage.getItem(LAYOUT_STORAGE_KEY); } catch {}
  update(pref, false);

  bar.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-view]");
    if (btn) update(btn.dataset.view, true);
  });

  window.addEventListener("resize", finish);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) finish();
  });

  // Allow pointer to follow a moving card during FLIP so tapping mid-flight captures smoothly.
  stack.addEventListener("pointerdown", (e) => {
    const card = e.target.closest(".wallet-card");
    if (card && running.has(card) && !e.target.closest("button") && card.hasPointerCapture !== undefined && e.isTrusted) {
      try { card.setPointerCapture(e.pointerId); } catch {}
    }
  }, true);

  // Scoped press feedback strictly on #layout-bar buttons (never overrides global menu/card feedback)
  const pressed = new Map();
  const release = (id) => {
    const b = pressed.get(id);
    if (!b) return;
    pressed.delete(id);
    b.classList.remove("soft-down");
  };
  bar.addEventListener("pointerdown", (e) => {
    const b = e.target.closest("button:not(:disabled)");
    if (!b || !enabled() || !e.isPrimary) return;
    release(e.pointerId);
    pressed.set(e.pointerId, b);
    b.classList.add("soft-down");
  }, true);
  for (const ev of ["pointerup", "pointercancel"]) {
    document.addEventListener(ev, (e) => release(e.pointerId), true);
  }
  window.addEventListener("blur", () => {
    for (const id of [...pressed.keys()]) release(id);
  });

  return {
    finish,
    take(id) {
      if (!running.size) return null;
      const active = [...running.keys()].find((c) => c.isConnected && c.dataset.cardId === id);
      const rect = active ? active.getBoundingClientRect() : null;
      finish();
      return rect;
    },
    getMode() {
      return normalizeLayoutMode(root.dataset.layout);
    },
  };
}
