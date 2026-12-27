// FlClash v0.9.7 / prism_ui timing, expressed as Web Animations.
// Hardware and routing never depend on a frame or an animation callback.

/**
 * Pure helper: computes exact initial translate3d offset for a hero card flight
 * so mid-animation interruptions reverse from the live visual rect with 0px jump.
 */
export function computeFlightStart(fromRect, toRect) {
  const dx = Math.round(fromRect.left - toRect.left + (fromRect.width - toRect.width) / 2);
  const dy = Math.round(fromRect.top - toRect.top + (fromRect.height - toRect.height) / 2);
  return { dx, dy };
}

/**
 * Exact evaluator for CSS cubic-bezier(0.2, 0, 0, 1) (standard Material emphasized decelerate).
 */
export function evalEmphasizedEase(u) {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  // Solve B_x(t) = u for x1=0.2, x2=0.0 via Newton-Raphson (5 iterations is < 1e-6)
  let t = u;
  for (let i = 0; i < 6; i++) {
    const mt = 1 - t;
    const x = 3 * mt * mt * t * 0.2 + t * t * t;
    const dx = 3 * mt * mt * 0.2 - 6 * mt * t * 0.2 + 3 * t * t;
    if (Math.abs(dx) < 1e-6) break;
    t = Math.min(1, Math.max(0, t - (x - u) / dx));
  }
  // B_y(t) for y1=0.0, y2=1.0: 3*(1-t)*t^2 + t^3 = t^2 * (3 - 2t)
  return t * t * (3 - 2 * t);
}

export function lerpRect(a, b, p) {
  return {
    left: a.left + (b.left - a.left) * p,
    top: a.top + (b.top - a.top) * p,
    width: a.width + (b.width - a.width) * p,
    height: a.height + (b.height - a.height) * p,
  };
}

/**
 * Pure helper: computes uniform cover scale + symmetric clip-path inset
 * to morph `targetRect` (e.g. expanded focus card) smoothly to/from `slotRect`
 * (e.g. list or 2-column grid card) without distorting aspect ratio.
 */
export function computeUniformClipFrame(slotRect, targetRect, slotRadius = 18) {
  const bw = Math.max(1, targetRect.width);
  const bh = Math.max(1, targetRect.height);
  const sw = Math.max(1, slotRect.width);
  const sh = Math.max(1, slotRect.height);
  const scale = Math.max(sw / bw, sh / bh);
  const dx = slotRect.left - targetRect.left + (sw - bw) / 2;
  const dy = slotRect.top - targetRect.top + (sh - bh) / 2;
  const cx = Math.max(0, (bw - sw / scale) / 2);
  const cy = Math.max(0, (bh - sh / scale) / 2);
  const radius = Math.max(0, slotRadius / scale);
  return {
    dx,
    dy,
    scale,
    cx,
    cy,
    radius,
    transform: `translate3d(${dx.toFixed(2)}px,${dy.toFixed(2)}px,0) scale(${scale.toFixed(4)})`,
    clipPath: `inset(${cy.toFixed(2)}px ${cx.toFixed(2)}px round ${radius.toFixed(2)}px)`,
  };
}

/**
 * Pure helper: computes the counter-transform for a child inside `#focus-card`
 * (such as `#focus-card-name` or `#focus-card-wave`) so that when `#focus-card`
 * is transformed by `frame` (`translate3d(dx,dy,0) scale(s)` around its center),
 * the child remains at its real visual size and aligns pixel-for-pixel with the
 * corresponding child inside the list/grid `.wallet-card`.
 */
export function computeChildCounterTransform(sourceChildRect, targetChildRect, targetRect, frame, visualScale = 1, anchor = "top-left") {
  const bcx = targetRect.left + targetRect.width / 2;
  const bcy = targetRect.top + targetRect.height / 2;
  const s = Math.max(0.01, frame.scale);

  const sx = anchor === "center" ? sourceChildRect.left + sourceChildRect.width / 2 : sourceChildRect.left;
  const sy = anchor === "center" ? sourceChildRect.top + sourceChildRect.height / 2 : sourceChildRect.top;
  const tx = anchor === "center" ? targetChildRect.left + targetChildRect.width / 2 : targetChildRect.left;
  const ty = anchor === "center" ? targetChildRect.top + targetChildRect.height / 2 : targetChildRect.top;

  const nx = (sx - bcx - frame.dx) / s - (tx - bcx);
  const ny = (sy - bcy - frame.dy) / s - (ty - bcy);
  const invScale = visualScale / s;
  return {
    nx,
    ny,
    invScale,
    transform: `translate3d(${nx.toFixed(2)}px,${ny.toFixed(2)}px,0) scale(${invScale.toFixed(4)})`,
  };
}

/**
 * Samples synchronized multi-step keyframes along the emphasized ease curve so that:
 * - Visual corner radius transitions strictly linearly (zero mid-flight R-corner bulge/twitch)
 * - Child title & wave icon maintain exact 1:1 visual scale at every frame (zero mid-flight bloat)
 */
export function buildSynchronizedMorphKeyframes({
  startRect,
  endRect,
  targetRect,
  startRadius,
  endRadius,
  nameSpec = null,
  waveSpec = null,
  steps = 20,
}) {
  const cardFrames = [];
  const nameFrames = nameSpec ? [] : null;
  const waveFrames = waveSpec ? [] : null;

  for (let i = 0; i <= steps; i++) {
    const u = i / steps;
    const p = evalEmphasizedEase(u);
    const rect = lerpRect(startRect, endRect, p);
    const visRadius = startRadius + (endRadius - startRadius) * p;
    const frame = computeUniformClipFrame(rect, targetRect, visRadius);
    cardFrames.push({
      offset: u,
      transform: frame.transform,
      clipPath: frame.clipPath,
    });

    if (nameSpec) {
      const cRect = lerpRect(nameSpec.startRect, nameSpec.endRect, p);
      const vScale = nameSpec.startScale + (nameSpec.endScale - nameSpec.startScale) * p;
      const cTf = computeChildCounterTransform(cRect, nameSpec.targetRect, targetRect, frame, vScale, "top-left");
      nameFrames.push({ offset: u, transform: cTf.transform });
    }
    if (waveSpec) {
      const cRect = lerpRect(waveSpec.startRect, waveSpec.endRect, p);
      const vScale = waveSpec.startScale + (waveSpec.endScale - waveSpec.startScale) * p;
      const cTf = computeChildCounterTransform(cRect, waveSpec.targetRect, targetRect, frame, vScale, "center");
      waveFrames.push({ offset: u, transform: cTf.transform });
    }
  }

  return { cardFrames, nameFrames, waveFrames };
}

/**
 * Extracts translateY and uniform scale from a computed CSS 2D/3D matrix string.
 */
export function parseMatrixTransform(transformStr) {
  if (!transformStr || transformStr === "none") {
    return { tx: 0, ty: 0, scale: 1 };
  }
  const m3d = transformStr.match(/^matrix3d\((.+)\)$/);
  if (m3d) {
    const v = m3d[1].split(",").map(Number);
    if (v.length === 16) {
      return {
        tx: Number.isFinite(v[12]) ? v[12] : 0,
        ty: Number.isFinite(v[13]) ? v[13] : 0,
        scale: Number.isFinite(v[0]) ? v[0] : 1,
      };
    }
  }
  const m2d = transformStr.match(/^matrix\((.+)\)$/);
  if (m2d) {
    const v = m2d[1].split(",").map(Number);
    if (v.length === 6) {
      return {
        tx: Number.isFinite(v[4]) ? v[4] : 0,
        ty: Number.isFinite(v[5]) ? v[5] : 0,
        scale: Number.isFinite(v[0]) ? v[0] : 1,
      };
    }
  }
  return { tx: 0, ty: 0, scale: 1 };
}

export function createMotion(dock, names, current, select, walletLayouts = null) {
  const root = document.documentElement;
  const indicator = dock.querySelector("#indicator");
  const track = indicator.parentElement;
  const mode = document.getElementById("motion-mode");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const offsets = new Map();
  let travel, flight, drag, cleanup, suppressClickUntil = 0;
  const buttons = [...mode.querySelectorAll("button")];
  try {
    mode.value = localStorage.getItem("vault-motion") || "slide";
  } catch (err) {
    console.warn("[motion] Failed to read vault-motion preference:", err);
    mode.value = "slide";
  }
  if (!buttons.some(b => b.dataset.motionValue === mode.value)) mode.value = "slide";
  const enabled = () => !reduced.matches && mode.value !== "off" && !!indicator.animate;

  function apply() {
    buttons.forEach(b => b.setAttribute("aria-pressed", String(b.dataset.motionValue === mode.value)));
    root.dataset.motion = enabled() ? mode.value : "off";
    if (!enabled()) {
      reset();
      clearFlight();
    }
  }
  for (const button of buttons) {
    button.onclick = () => {
      mode.value = button.dataset.motionValue;
      try {
        localStorage.setItem("vault-motion", mode.value);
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
    const unit = rect.width / names.length;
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
    move(names.indexOf(current()), true);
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

  function reset() {
    cleanup?.();
    drag = null;
    travel?.cancel();
    indicator.style.transform = "translateX(" + names.indexOf(current()) * 100 + "%)";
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
      const slide = mode.value === "slide";
      const timing = slide
        ? { duration: 280, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
        : { duration: 210, easing: "ease-in-out" };
      const outgoing = prev.animate(
        slide
          ? [{ transform: "none" }, { transform: "translateX(" + (-sign * innerWidth) + "px)" }]
          : [{ opacity: 1 }, { opacity: 0 }],
        timing
      );
      const incoming = next.animate(
        slide
          ? [{ transform: "translateX(" + (sign * innerWidth) + "px)" }, { transform: "none" }]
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

  // Unified Focus Animation Timeline State (120Hz Pure Compositor Engine)
  let flightSource = null;
  let flightCardId = null;
  let flightPhase = "idle"; // "idle" | "opening" | "open" | "closing"
  let flightLayoutMode = "stack";
  let deckAnims = [];
  let chromeAnim = null;
  let pendingCleanupRaf = 0;

  function cancelPendingCleanup() {
    if (pendingCleanupRaf) {
      cancelAnimationFrame(pendingCleanupRaf);
      pendingCleanupRaf = 0;
    }
  }

  function cancelActiveAnimationsOnly() {
    cancelPendingCleanup();
    flight?.cancel();
    flight = null;
    for (const a of deckAnims) a.cancel();
    deckAnims = [];
    chromeAnim?.cancel();
    chromeAnim = null;
  }

  function clearFlight() {
    cancelActiveAnimationsOnly();
    flightSource?.classList.remove("is-flight-source");
    flightSource = null;
    flightCardId = null;
    flightPhase = "idle";
    document.querySelectorAll(".wallet-card.is-flight-source").forEach(c => c.classList.remove("is-flight-source"));
    const stage = document.getElementById("focus-stage");
    const target = document.getElementById("focus-card");
    stage?.classList.remove("is-closing");
    if (target) {
      for (const a of target.getAnimations?.() || []) a.cancel();
      target.style.opacity = "";
      target.style.transform = "";
      target.style.clipPath = "";
      target.style.borderRadius = "";
      target.style.willChange = "";
      target.style.transition = "";
    }
  }

  /**
   * 120Hz GPU-compositor fullscreen open/close timeline:
   * - Zero clip-path / border-radius rasterization stalls in list/grid modes.
   * - Pure translate3d + uniform scale + opacity animations (260ms open / 230ms close).
   * - Seamless mid-flight interruption from live visual rect & zero end-frame flash.
   */
  function focus(id, open, releaseRect = null) {
    root.classList.toggle("simulating", Boolean(open));
    const stage = document.getElementById("focus-stage");
    const target = document.getElementById("focus-card");
    const masthead = document.querySelector(".masthead");
    const allCards = [...document.querySelectorAll(".wallet-card")];
    const source = allCards.find(c => c.dataset.cardId === id);

    // If a card is tapped mid-layout-switch, capture its live visual rect and stop layout settle.
    const takenRect = open ? (walletLayouts?.take?.(id) || null) : null;

    if (!source || !target || !enabled()) {
      clearFlight();
      return;
    }

    const layoutMode = root.dataset.layout || "stack";
    const isStack = layoutMode === "stack";
    const validReleaseRect = releaseRect && Number.isFinite(releaseRect.width) && Number.isFinite(releaseRect.left)
      ? releaseRect
      : null;

    // 1. SAMPLE LIVE VISUAL STATE BEFORE CANCELLING ANY IN-FLIGHT ANIMATIONS
    const wasInFlight = flightPhase === "opening" || flightPhase === "closing";
    const isSameCard = flightCardId === id;
    let liveHeroRect = null;
    let liveHeroOpacity = 1;
    const liveSiblingStates = new Map();
    let liveMastheadState = null;

    if (wasInFlight && isSameCard) {
      const activeHero = (flightLayoutMode === "stack" && flightPhase === "closing") ? source : target;
      liveHeroRect = activeHero.getBoundingClientRect();
      const hop = parseFloat(getComputedStyle(activeHero).opacity);
      liveHeroOpacity = Number.isFinite(hop) ? hop : 1;

      for (const c of allCards) {
        if (c === source) continue;
        const cs = getComputedStyle(c);
        const parsed = parseMatrixTransform(cs.transform);
        const op = parseFloat(cs.opacity);
        liveSiblingStates.set(c, {
          ty: parsed.ty,
          scale: parsed.scale,
          opacity: Number.isFinite(op) ? op : 1,
        });
      }
      if (masthead && isStack) {
        const ms = getComputedStyle(masthead);
        const mp = parseMatrixTransform(ms.transform);
        const mop = parseFloat(ms.opacity);
        liveMastheadState = {
          ty: mp.ty,
          opacity: Number.isFinite(mop) ? mop : 1,
        };
      }
    }

    // 2. CANCEL OLD ANIMATIONS & CLEAR PRESSING STATE IN ONE WRITE BATCH
    cancelActiveAnimationsOnly();
    stage?.classList.remove("is-closing");
    target.style.opacity = "";
    target.style.transform = "";
    target.style.clipPath = "";
    target.style.borderRadius = "";
    target.style.willChange = "";
    for (const c of allCards) {
      c.classList.remove("is-pressing");
      c.classList.remove("is-flight-source");
    }
    target.classList.remove("is-pressing");

    // 3. SINGLE BATCHED READ OF RESTING GEOMETRY
    const a = source.getBoundingClientRect();
    const b = target.getBoundingClientRect();
    if (!a.width || !b.width) {
      clearFlight();
      return;
    }

    const vh = window.innerHeight || 900;
    const visibleSiblings = [];
    for (const c of allCards) {
      if (c === source) continue;
      const cr = c.getBoundingClientRect();
      if (cr.bottom >= -48 && cr.top <= vh + 48) {
        visibleSiblings.push({ el: c, rect: cr });
      }
    }

    const fullDelta = computeFlightStart(a, b);
    const fullDist = Math.hypot(fullDelta.dx, fullDelta.dy) || 1;
    const ease = "cubic-bezier(0.22, 1, 0.36, 1)";
    const baseDur = open ? 260 : 230;

    flightCardId = id;
    flightSource = source;
    flightLayoutMode = layoutMode;

    // -----------------------------------------------------------------------
    // NON-STACK LAYOUTS (list / grid): 100% GPU Compositor Transform + Opacity
    // Zero clip-path, zero border-radius thrash, zero child counter-scale lag.
    // -----------------------------------------------------------------------
    if (!isStack) {
      const slotScale = Math.min(0.92, Math.max(0.62, Math.min(a.width / b.width, a.height / b.height)));

      if (open) {
        flightPhase = "opening";
        source.classList.add("is-flight-source");

        const startRect = liveHeroRect || takenRect || a;
        const startDelta = computeFlightStart(startRect, b);
        const startScale = liveHeroRect
          ? Math.min(1, Math.max(0.55, startRect.width / b.width))
          : slotScale;
        const startOp = liveHeroRect ? liveHeroOpacity : 0.32;
        const travelRatio = liveHeroRect
          ? Math.min(1, Math.max(0.45, Math.hypot(startDelta.dx, startDelta.dy) / fullDist))
          : 1;
        const dur = Math.round(baseDur * travelRatio);

        target.style.willChange = "transform, opacity";

        for (const { el: c } of visibleSiblings) {
          const live = liveSiblingStates.get(c);
          const sOp = live ? live.opacity : 1;
          deckAnims.push(c.animate(
            [{ opacity: sOp }, { opacity: 0 }],
            { duration: Math.max(100, Math.round(140 * travelRatio)), easing: "ease-out", fill: "forwards" }
          ));
        }

        const anim = target.animate(
          [
            { transform: `translate3d(${startDelta.dx}px,${startDelta.dy}px,0) scale(${startScale.toFixed(4)})`, opacity: startOp },
            { transform: "translate3d(0,0,0) scale(1)", opacity: 1 },
          ],
          { duration: dur, easing: ease, fill: "none" }
        );
        flight = anim;
        anim.onfinish = () => {
          if (flight === anim) {
            flight = null;
            flightPhase = "open";
            target.style.willChange = "";
          }
        };
        anim.oncancel = () => {
          if (flight === anim) {
            flight = null;
            target.style.willChange = "";
          }
        };
      } else {
        flightPhase = "closing";
        if (stage) stage.classList.add("is-closing");
        source.classList.add("is-flight-source");

        const startRect = validReleaseRect || liveHeroRect || b;
        const startDelta = (validReleaseRect || liveHeroRect) ? computeFlightStart(startRect, b) : { dx: 0, dy: 0 };
        const endDelta = fullDelta;
        const startScale = validReleaseRect
          ? 1
          : (liveHeroRect ? Math.min(1, Math.max(0.55, liveHeroRect.width / b.width)) : 1);
        const startOp = liveHeroRect ? liveHeroOpacity : 1;
        const dist = Math.hypot(endDelta.dx - startDelta.dx, endDelta.dy - startDelta.dy);
        const travelRatio = (validReleaseRect || liveHeroRect)
          ? Math.min(1, Math.max(0.45, dist / fullDist))
          : 1;
        const dur = Math.round(baseDur * travelRatio);

        target.style.willChange = "transform, opacity";

        for (const { el: c } of visibleSiblings) {
          const live = liveSiblingStates.get(c);
          const sOp = live ? live.opacity : 0;
          deckAnims.push(c.animate(
            [{ opacity: sOp }, { opacity: 1 }],
            { duration: dur, easing: ease, fill: "none" }
          ));
        }

        const anim = target.animate(
          [
            { transform: `translate3d(${startDelta.dx}px,${startDelta.dy}px,0) scale(${startScale.toFixed(4)})`, opacity: startOp },
            { transform: `translate3d(${endDelta.dx}px,${endDelta.dy}px,0) scale(${slotScale.toFixed(4)})`, opacity: 0.24 },
          ],
          { duration: dur, easing: ease, fill: "forwards" }
        );
        flight = anim;
        const done = () => {
          if (flight !== anim) return;
          flight = null;
          flightPhase = "idle";
          flightCardId = null;
          source.classList.remove("is-flight-source");
          flightSource = null;
          stage?.classList.remove("is-closing");
          // Wait 1 paint after stage becomes hidden before releasing fill:forwards -> zero end-frame flash!
          cancelPendingCleanup();
          pendingCleanupRaf = requestAnimationFrame(() => {
            pendingCleanupRaf = 0;
            if (flightPhase !== "idle") return;
            target.style.opacity = "";
            target.style.transform = "";
            target.style.willChange = "";
            try { anim.cancel(); } catch {}
            for (const a2 of deckAnims) a2.cancel();
            deckAnims = [];
            chromeAnim?.cancel();
            chromeAnim = null;
          });
        };
        anim.onfinish = anim.oncancel = done;
      }
      return;
    }

    // -----------------------------------------------------------------------
    // STACK LAYOUT: 120Hz Google Wallet Deck Fan-Out / Fan-In (0px Jump)
    // -----------------------------------------------------------------------
    if (open) {
      flightPhase = "opening";
      source.classList.add("is-flight-source");

      const heroOrigin = takenRect || liveHeroRect;
      const startDelta = heroOrigin ? computeFlightStart(heroOrigin, b) : fullDelta;
      const travelRatio = liveHeroRect
        ? Math.min(1, Math.max(0.4, Math.hypot(startDelta.dx, startDelta.dy) / fullDist))
        : 1;
      const dur = Math.round(baseDur * travelRatio);

      if (masthead) {
        const mStartOp = liveMastheadState ? liveMastheadState.opacity : 1;
        const mStartY = liveMastheadState ? Math.round(liveMastheadState.ty) : 0;
        chromeAnim = masthead.animate(
          [
            { opacity: mStartOp, transform: `translate3d(0,${mStartY}px,0)` },
            { opacity: 0, transform: "translate3d(0,-8px,0)" },
          ],
          { duration: Math.max(60, Math.round(90 * travelRatio)), easing: "ease-out", fill: "forwards" }
        );
      }

      const sibDur = Math.max(120, Math.round(200 * travelRatio));
      for (const { el: c, rect: cr } of visibleSiblings) {
        const ody = Math.round(b.top - cr.top + 8);
        const live = liveSiblingStates.get(c);
        const sY = live ? Math.round(live.ty) : 0;
        const sScale = live ? live.scale : 1;
        const sOp = live ? live.opacity : 1;
        const midY = Math.round(sY + (ody - sY) * 0.82);
        const sa = c.animate(
          [
            { transform: `translate3d(0,${sY}px,0) scale(${sScale})`, opacity: sOp, offset: 0 },
            { transform: `translate3d(0,${midY}px,0) scale(0.97)`, opacity: Math.min(1, sOp), offset: 0.68 },
            { transform: `translate3d(0,${ody}px,0) scale(0.96)`, opacity: 0, offset: 1 },
          ],
          { duration: sibDur, easing: ease, fill: "forwards" }
        );
        deckAnims.push(sa);
      }

      target.style.willChange = "transform";
      const anim = target.animate(
        [
          { transform: `translate3d(${startDelta.dx}px,${startDelta.dy}px,0)` },
          { transform: "translate3d(0,0,0)" },
        ],
        { duration: dur, easing: ease, fill: "none" }
      );
      flight = anim;
      anim.onfinish = () => {
        if (flight === anim) {
          flight = null;
          flightPhase = "open";
          target.style.willChange = "";
        }
      };
      anim.oncancel = () => {
        if (flight === anim) {
          flight = null;
          target.style.willChange = "";
        }
      };
    } else {
      flightPhase = "closing";
      if (stage) stage.classList.add("is-closing");
      target.style.opacity = "0";
      source.classList.remove("is-flight-source");

      const closeOrigin = validReleaseRect || liveHeroRect;
      const startDelta = closeOrigin
        ? computeFlightStart(closeOrigin, a)
        : { dx: -fullDelta.dx, dy: -fullDelta.dy };
      const travelRatio = closeOrigin
        ? Math.min(1, Math.max(0.4, Math.hypot(startDelta.dx, startDelta.dy) / fullDist))
        : 1;
      const dur = Math.round(baseDur * travelRatio);

      if (masthead) {
        const mStartOp = liveMastheadState ? liveMastheadState.opacity : 0;
        const mStartY = liveMastheadState ? Math.round(liveMastheadState.ty) : -8;
        chromeAnim = masthead.animate(
          [
            { opacity: mStartOp, transform: `translate3d(0,${mStartY}px,0)` },
            { opacity: 1, transform: "translate3d(0,0,0)" },
          ],
          { duration: Math.max(100, Math.round(150 * travelRatio)), delay: 40, easing: ease, fill: "backwards" }
        );
      }

      for (const { el: c, rect: cr } of visibleSiblings) {
        const ody = Math.round(b.top - cr.top + 8);
        const live = liveSiblingStates.get(c);
        const sY = live ? Math.round(live.ty) : ody;
        const sScale = live ? live.scale : 0.96;
        const sOp = live ? live.opacity : 0;
        const sa = c.animate(
          [
            { transform: `translate3d(0,${sY}px,0) scale(${sScale})`, opacity: sOp, offset: 0 },
            { transform: `translate3d(0,${Math.round(sY * 0.82)}px,0) scale(${Math.min(1, sScale + 0.01)})`, opacity: Math.max(sOp, 0.85), offset: 0.18 },
            { transform: "translate3d(0,0,0) scale(1)", opacity: 1, offset: 1 },
          ],
          { duration: dur, easing: ease, fill: "none" }
        );
        deckAnims.push(sa);
      }

      source.style.willChange = "transform";
      const anim = source.animate(
        [
          { transform: `translate3d(${startDelta.dx}px,${startDelta.dy}px,0)` },
          { transform: "translate3d(0,0,0)" },
        ],
        { duration: dur, easing: ease, fill: "none" }
      );
      flight = anim;
      const done = () => {
        if (flight !== anim) return;
        flight = null;
        flightPhase = "idle";
        flightCardId = null;
        flightSource = null;
        source.style.willChange = "";
        stage?.classList.remove("is-closing");
        cancelPendingCleanup();
        pendingCleanupRaf = requestAnimationFrame(() => {
          pendingCleanupRaf = 0;
          if (flightPhase !== "idle") return;
          target.style.opacity = "";
          for (const a2 of deckAnims) a2.cancel();
          deckAnims = [];
          chromeAnim?.cancel();
          chromeAnim = null;
        });
      };
      anim.onfinish = anim.oncancel = done;
    }
  }

  return { begin, move, focus, reset, clearFlight };
}
