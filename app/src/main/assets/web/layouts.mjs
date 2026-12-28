// NFCVault X — Wallet layout switcher (stack / list / grid) with silky non-distorting transitions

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
  const ease = "cubic-bezier(0.22, 1, 0.36, 1)";
  const enabled = () => root.dataset.motion !== "off" && typeof bar.animate === "function";

  function finish() {
    for (const [elNode, animation] of running.entries()) {
      try { animation.cancel(); } catch (err) { console.warn("[NFCVault:layouts.cancel]", err); }
      elNode.style.willChange = "";
    }
    running.clear();
  }

  function update(rawMode, animate = false) {
    const mode = normalizeLayoutMode(rawMode);
    if (root.dataset.layout === mode || stack.classList.contains("is-dragging-active")) return;

    const prevMode = normalizeLayoutMode(root.dataset.layout);
    const cards = Array.from(stack.children);

    finish();
    root.dataset.layout = mode;
    bar.style.setProperty("--slot", String(VALID_LAYOUTS.indexOf(mode)));
    for (const btn of bar.children) {
      btn.setAttribute("aria-pressed", String(btn.dataset.view === mode));
    }

    if (!animate) return;
    try { tick(); } catch (err) { console.warn("[NFCVault:layouts.tick]", err); }
    try { localStorage.setItem(LAYOUT_STORAGE_KEY, mode); } catch (err) { console.warn("[NFCVault:layouts.save]", err); }
    if (!enabled() || !cards.length) return;

    // Uniform-scale, non-distorting staggered settle (zero squished text, zero overlapping collisions!)
    const vh = window.innerHeight || 900;
    const enterY = mode === "stack" ? 14 : (prevMode === "stack" ? -10 : 8);
    cards.forEach((c, i) => {
      const rect = c.getBoundingClientRect();
      if (!rect.height || rect.top > vh + 80 || rect.bottom < -80) return;
      c.style.willChange = "transform, opacity";
      const delay = Math.min(i, 6) * 18;
      const anim = c.animate(
        [
          { transform: `translate3d(0, ${enterY}px, 0) scale(0.972)`, opacity: 0.28 },
          { transform: "translate3d(0, 0, 0) scale(1)", opacity: 1 },
        ],
        { duration: 225, delay, easing: ease, fill: "backwards" }
      );
      running.set(c, anim);
      const cleanup = () => {
        if (running.get(c) === anim) running.delete(c);
        c.style.willChange = "";
      };
      anim.onfinish = cleanup;
      anim.oncancel = cleanup;
    });
  }

  let pref = null;
  try { pref = localStorage.getItem(LAYOUT_STORAGE_KEY); } catch (err) { console.warn("[NFCVault:layouts.load]", err); }
  update(pref, false);

  bar.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-view]");
    if (btn) update(btn.dataset.view, true);
  });

  window.addEventListener("resize", finish);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) finish();
  });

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
