/**
 * motion_math.mjs — Pure geometric interpolation & Container Transform math.
 * Unidirectional DAG Level 0 (shared by motion.mjs and motion_focus.mjs).
 */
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
  ghostScaleBase = 0,
  waveSpec = null,
  steps = 20,
}) {
  const cardFrames = [];
  const nameFrames = nameSpec ? [] : null;
  const ghostNameFrames = (nameSpec && ghostScaleBase > 0) ? [] : null;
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
      if (ghostNameFrames) {
        // Exact same top-left origin & visual font size as targetName on every frame (zero drift, clipped inside #focus-card)
        const gScale = vScale / ghostScaleBase;
        const gTf = computeChildCounterTransform(cRect, nameSpec.targetRect, targetRect, frame, gScale, "top-left");
        ghostNameFrames.push({ offset: u, transform: gTf.transform });
      }
    }
    if (waveSpec) {
      const cRect = lerpRect(waveSpec.startRect, waveSpec.endRect, p);
      const vScale = waveSpec.startScale + (waveSpec.endScale - waveSpec.startScale) * p;
      const cTf = computeChildCounterTransform(cRect, waveSpec.targetRect, targetRect, frame, vScale, "center");
      waveFrames.push({ offset: u, transform: cTf.transform });
    }
  }

  return { cardFrames, nameFrames, ghostNameFrames, waveFrames };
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

