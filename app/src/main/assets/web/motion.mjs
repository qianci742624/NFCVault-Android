/**
 * motion.mjs — Tab/Dock Motion Transitions & Public Motion Facade.
 * Unidirectional DAG Level 2 (delegates pure math to motion_math.mjs and focus flights to motion_focus.mjs).
 */
import { createFocusAnimator } from "./motion_focus.mjs";
export {
  buildSynchronizedMorphKeyframes,
  computeChildCounterTransform,
  computeFlightStart,
  computeUniformClipFrame,
  evalEmphasizedEase,
  lerpRect,
  parseMatrixTransform,
} from "./motion_math.mjs";

export function createMotion(dock, names, current, select, walletLayouts = null) {
  const root = document.documentElement;
  const indicator = dock?.querySelector("#indicator") || null;
  const track = indicator?.parentElement || null;
  const mode = document.getElementById("motion-mode");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const offsets = new Map();
  let travel, drag, cleanup, suppressClickUntil = 0;
  const buttons = mode ? [...mode.querySelectorAll("button")] : [];
  let modeVal = "slide";
  try {
    modeVal = localStorage.getItem("vault-motion") || "slide";
  } catch (err) {
    console.warn("[motion] Failed to read vault-motion preference:", err);
    modeVal = "slide";
  }
  if (buttons.length > 0) {
    if (!buttons.some(b => b.dataset.motionValue === modeVal)) modeVal = "slide";
  } else if (!["slide", "fade", "off"].includes(modeVal)) {
    modeVal = "slide";
  }
  if (mode) mode.value = modeVal;
  const enabled = () => !reduced.matches && modeVal !== "off" && !!indicator?.animate;
  const { focus, clearFlight } = createFocusAnimator({ root, enabled, walletLayouts });

  function apply() {
    buttons.forEach(b => b.setAttribute("aria-pressed", String(b.dataset.motionValue === modeVal)));
    root.dataset.motion = enabled() ? modeVal : "off";
    if (!enabled()) {
      reset();
      clearFlight();
    }
  }
  for (const button of buttons) {
    button.onclick = () => {
      modeVal = button.dataset.motionValue;
      if (mode) mode.value = modeVal;
      try {
        localStorage.setItem("vault-motion", modeVal);
      } catch (err) {
        console.warn("[motion] Failed to save vault-motion preference:", err);
      }
      apply();
    };
  }
  reduced.addEventListener("change", apply);
  apply();

  // Sample a unit-mass damped spring. Start at the current presentation
  // position so another tap can redirect an in-flight indicator.
  function move(index, released = false) {
    if (!indicator || !track) return;
    const start = indicator.getBoundingClientRect().left - track.getBoundingClientRect().left;
    travel?.cancel();
    indicator.style.transform = "translateX(" + index * 100 + "%)";
    const end = track.getBoundingClientRect().width * index / names.length;
    if (!enabled() || !track.offsetWidth || Math.abs(start - end) < 0.1) return;
    const duration = released ? 500 : 400;
    const damping = released ? 0.68 : 0.85;
    const w = Math.sqrt(1 - damping * damping);
    const frames = Array.from({ length: 61 }, (_, i) => {
      const t = 2 * Math.PI * i / 60;
      const residual = i === 60 ? 0 : Math.exp(-damping * t) *
        (Math.cos(w * t) + damping / w * Math.sin(w * t));
      const x = end + (start - end) * residual;
      const stretch = 1 + 0.09 * Math.sin(Math.PI * i / 30) * Math.exp(-t * 0.45);
      return { transform: "translateX(" + x + "px) scaleX(" + stretch + ")" };
    });
    travel = indicator.animate(frames, duration);
  }

  const currentIndex = () => Math.max(0, names.indexOf(current()));

  if (dock && track && indicator) {
    dock.addEventListener("pointerdown", e => {
      if (!e.isPrimary || e.button !== 0 || !e.target.closest("button")) return;
      drag = { id: e.pointerId, x: e.clientX, moved: false };
    });
    dock.addEventListener("pointermove", e => {
      if (!drag || drag.id !== e.pointerId) return;
      if (!drag.moved && Math.abs(drag.x - e.clientX) < 7) return;
      dock.setPointerCapture(e.pointerId);
      drag.moved = true;
      travel?.cancel();
      const rect = track.getBoundingClientRect();
      const unit = rect.width / Math.max(1, names.length);
      const x = Math.max(0, Math.min(names.length - 1, (e.clientX - rect.left) / unit - 0.5));
      indicator.style.transform = "translateX(" + x * 100 + "%) scale(1.06)";
      drag.index = Math.round(x);
    });
    dock.addEventListener("pointerup", e => {
      if (drag?.id !== e.pointerId) return;
      const last = drag;
      drag = null;
      if (!last.moved) return;
      suppressClickUntil = performance.now() + 260;
      const box = dock.getBoundingClientRect();
      const target = e.clientY < box.top - 20 || e.clientY > box.bottom + 20 ? current() : names[last.index];
      if (target !== current()) select(target);
      move(currentIndex(), true);
    });
    dock.addEventListener("lostpointercapture", e => {
      if (drag?.id === e.pointerId) reset();
    });
    dock.addEventListener("pointercancel", reset);
    dock.addEventListener("click", e => {
      if (performance.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, true);
  }

  function reset() {
    cleanup?.();
    drag = null;
    travel?.cancel();
    if (indicator) {
      indicator.style.transform = "translateX(" + currentIndex() * 100 + "%)";
    }
  }

  function begin(from, to, panels, split) {
    cleanup?.();
    if (split || from === to) return () => {};
    const prev = panels.find(p => p.dataset.panel === from);
    const next = panels.find(p => p.dataset.panel === to);
    if (!prev || !next) return () => {};
    offsets.set(from, window.scrollY);
    const rect = prev.getBoundingClientRect();
    if (enabled()) {
      prev.inert = true;
      prev.classList.add("departing");
      Object.assign(prev.style, { top: rect.top + "px", left: rect.left + "px", width: rect.width + "px" });
    }
    return () => {
      window.scrollTo(0, offsets.get(to) || 0);
      if (!prev.classList.contains("departing")) return;
      const sign = names.indexOf(to) > names.indexOf(from) ? 1 : -1;
      const slide = modeVal === "slide";
      const timing = slide
        ? { duration: 280, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
        : { duration: 210, easing: "ease-in-out" };
      const outgoing = prev.animate(
        slide
          ? [{ transform: "none" }, { transform: "translateX(" + (-sign * window.innerWidth) + "px)" }]
          : [{ opacity: 1 }, { opacity: 0 }],
        timing
      );
      const incoming = next.animate(
        slide
          ? [{ transform: "translateX(" + (sign * window.innerWidth) + "px)" }, { transform: "none" }]
          : [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }],
        timing
      );
      const done = () => {
        if (cleanup !== done) return;
        cleanup = null;
        outgoing.cancel();
        incoming.cancel();
        prev.classList.remove("departing");
        prev.inert = false;
        Object.assign(prev.style, { top: "", left: "", width: "" });
      };
      cleanup = done;
      incoming.onfinish = incoming.oncancel = done;
    };
  }

  return { begin, move, focus, reset, clearFlight };
}
