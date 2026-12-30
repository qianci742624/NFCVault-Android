/**
 * motion_focus.mjs — Fullscreen Focus Stage Card Flight & Synchronized Container Transform.
 * Unidirectional DAG Level 1 (depends only on motion_math.mjs).
 */
import {
  buildSynchronizedMorphKeyframes,
  computeFlightStart,
  evalEmphasizedEase,
  lerpRect,
  parseMatrixTransform,
} from "./motion_math.mjs";

export function createFocusAnimator({ root, enabled, walletLayouts }) {
  let flight = null;
  // Unified Focus Animation Timeline State
  let flightSource = null;
  let flightCardId = null;
  let flightPhase = "idle"; // "idle" | "opening" | "open" | "closing"
  let flightLayoutMode = "stack";
  let activeMorph = null; // tracks exact start/end rects & radii for seamless mid-flight reversal
  let deckAnims = [];
  let childAnims = [];
  let chromeAnim = null;
  let titleGhostEl = null;
  let titleGhostAnim = null;
  let pendingCleanupRaf = 0;

  function removeTitleGhost() {
    titleGhostAnim?.cancel();
    titleGhostAnim = null;
    if (titleGhostEl) {
      titleGhostEl.remove();
      titleGhostEl = null;
    }
  }

  function cancelPendingCleanup() {
    if (pendingCleanupRaf) {
      cancelAnimationFrame(pendingCleanupRaf);
      pendingCleanupRaf = 0;
    }
  }

  function cancelActiveAnimationsOnly() {
    cancelPendingCleanup();
    removeTitleGhost();
    flight?.cancel();
    flight = null;
    activeMorph = null;
    for (const a of deckAnims) a.cancel();
    deckAnims = [];
    for (const a of childAnims) a.cancel();
    childAnims = [];
    chromeAnim?.cancel();
    chromeAnim = null;
  }

  function resetFocusChildStyles() {
    const targetName = document.getElementById("focus-card-name");
    const targetWave = document.getElementById("focus-card-wave");
    if (targetName) {
      targetName.style.transformOrigin = "";
      targetName.style.transform = "";
      targetName.style.opacity = "";
      targetName.style.willChange = "";
    }
    if (targetWave) {
      targetWave.style.transformOrigin = "";
      targetWave.style.transform = "";
      targetWave.style.willChange = "";
    }
  }

  function clearFlight() {
    cancelActiveAnimationsOnly();
    resetFocusChildStyles();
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
   * Unified focus open/close timeline:
   * - In stack mode: authentic deck fan-out/in with 0px jump mid-flight reversal.
   * - In list/grid mode: pixel-accurate synchronized Container Transform matching the exact
   *   slot rectangle, corner radius, title & wave icon (zero overflow, zero translucent ghosting),
   *   paired with deferred native IPC and scroll-lock decoupling for smooth frame pacing.
   */
  function focus(id, open, releaseRect = null) {
    root.classList.toggle("simulating", Boolean(open));
    const stage = document.getElementById("focus-stage");
    const target = document.getElementById("focus-card");
    const targetName = document.getElementById("focus-card-name");
    const targetWave = document.getElementById("focus-card-wave");
    const masthead = document.querySelector(".masthead");
    const allCards = [...document.querySelectorAll(".wallet-card")];
    const source = allCards.find(c => c.dataset.cardId === id);

    // If a card is tapped mid-layout-switch, capture its live visual rect and stop layout settle.
    const takenRect = open ? (walletLayouts?.take?.(id) || null) : null;

    if (!source || !target || !enabled() || document.hidden) {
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
    let liveMorphState = null;
    const liveSiblingStates = new Map();
    let liveMastheadState = null;
    let liveNameOpacity = null;
    let liveGhostOpacity = null;

    if (wasInFlight && isSameCard) {
      const activeHero = (flightLayoutMode === "stack" && flightPhase === "closing") ? source : target;
      liveHeroRect = activeHero.getBoundingClientRect();
      if (targetName) {
        const nOp = parseFloat(getComputedStyle(targetName).opacity);
        if (Number.isFinite(nOp)) liveNameOpacity = nOp;
      }
      if (titleGhostEl) {
        const gOp = parseFloat(getComputedStyle(titleGhostEl).opacity);
        if (Number.isFinite(gOp)) liveGhostOpacity = gOp;
      }
      if (flightLayoutMode !== "stack" && activeMorph && flight) {
        const u = flight.effect?.getComputedTiming?.()?.progress;
        if (Number.isFinite(u)) {
          const p = evalEmphasizedEase(Math.min(1, Math.max(0, u)));
          liveMorphState = {
            rect: lerpRect(activeMorph.startRect, activeMorph.endRect, p),
            radius: activeMorph.startRadius + (activeMorph.endRadius - activeMorph.startRadius) * p,
            nameRect: activeMorph.nameSpec ? lerpRect(activeMorph.nameSpec.startRect, activeMorph.nameSpec.endRect, p) : null,
            nameScale: activeMorph.nameSpec ? activeMorph.nameSpec.startScale + (activeMorph.nameSpec.endScale - activeMorph.nameSpec.startScale) * p : 1,
            waveRect: activeMorph.waveSpec ? lerpRect(activeMorph.waveSpec.startRect, activeMorph.waveSpec.endRect, p) : null,
            waveScale: activeMorph.waveSpec ? activeMorph.waveSpec.startScale + (activeMorph.waveSpec.endScale - activeMorph.waveSpec.startScale) * p : 1,
          };
        }
      }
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
    resetFocusChildStyles();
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

    // 3. SINGLE BATCHED READ OF RESTING GEOMETRY & REAL CSS RADII
    const a = source.getBoundingClientRect();
    const b = target.getBoundingClientRect();
    if (!a.width || !b.width) {
      clearFlight();
      return;
    }

    const focusRadius = parseFloat(getComputedStyle(target).borderRadius) || 20;
    const slotRadius = parseFloat(getComputedStyle(source).borderRadius) || (layoutMode === "grid" ? 18 : focusRadius);

    const sourceName = source.querySelector(".wallet-card-name");
    const sourceWave = source.querySelector(".quick-emulate-btn, .card-wave-badge");
    const sNameRect = sourceName ? sourceName.getBoundingClientRect() : null;
    const tNameRect = targetName ? targetName.getBoundingClientRect() : null;
    const sWaveRect = sourceWave ? sourceWave.getBoundingClientRect() : null;
    const tWaveRect = targetWave ? targetWave.getBoundingClientRect() : null;
    const sourceNameCs = sourceName ? getComputedStyle(sourceName) : null;
    const targetNameCs = targetName ? getComputedStyle(targetName) : null;
    const sourceFontPx = sourceNameCs ? (parseFloat(sourceNameCs.fontSize) || 16) : 16;
    const targetFontPx = targetNameCs ? (parseFloat(targetNameCs.fontSize) || 16) : 16;
    const nameVisualScale = (sourceName && targetName && sNameRect?.width && tNameRect?.width)
      ? (sourceFontPx / targetFontPx)
      : 1;
    const isMultiLineSourceName = Boolean(sNameRect && sNameRect.height > sourceFontPx * 1.55);
    const isTruncatedName = Boolean(
      sourceName && targetName &&
      (sourceName.scrollWidth > sourceName.clientWidth + 1 || targetName.scrollWidth > targetName.clientWidth + 1)
    );
    const nameWidthRatioDiff = (sNameRect?.width && tNameRect?.width)
      ? Math.abs((sNameRect.width / tNameRect.width) - nameVisualScale)
      : 0;
    const useNameFadeThrough = !isStack && Boolean(
      sourceName && targetName && sourceNameCs && sNameRect?.width && tNameRect?.width &&
      (isMultiLineSourceName || (isTruncatedName && nameWidthRatioDiff > 0.14))
    );
    const waveVisualScale = (sWaveRect?.width && tWaveRect?.width)
      ? (sWaveRect.width / tWaveRect.width)
      : 1;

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
    const ease = "cubic-bezier(0.2, 0, 0, 1)";
    const baseDur = open ? 300 : 280;

    flightCardId = id;
    flightSource = source;
    flightLayoutMode = layoutMode;

    function spawnLockedTitleGhost(ghostTransformFrames, opacityFrames, dur, fillMode) {
      if (!sourceName || !sourceNameCs || !sNameRect || !tNameRect || !ghostTransformFrames?.length) return;
      const ghost = sourceName.cloneNode(true);
      ghost.setAttribute("aria-hidden", "true");
      ghost.removeAttribute("id");
      const gs = ghost.style;
      // Mount inside #focus-card at the exact resting top-left of #focus-card-name so it shares
      // #focus-card's GPU compositor coordinate space AND animated clip-path (zero drift, zero bleed).
      gs.position = "absolute";
      gs.left = `${(tNameRect.left - b.left).toFixed(2)}px`;
      gs.top = `${(tNameRect.top - b.top).toFixed(2)}px`;
      gs.width = `${sNameRect.width.toFixed(2)}px`;
      gs.height = isMultiLineSourceName ? "auto" : `${sNameRect.height.toFixed(2)}px`;
      gs.boxSizing = "border-box";
      gs.margin = "0";
      gs.padding = "0";
      gs.pointerEvents = "none";
      gs.zIndex = "3";
      gs.transformOrigin = "0 0";
      gs.willChange = "transform, opacity";
      gs.fontSize = sourceNameCs.fontSize;
      gs.fontWeight = sourceNameCs.fontWeight;
      gs.fontFamily = sourceNameCs.fontFamily;
      gs.lineHeight = sourceNameCs.lineHeight;
      gs.letterSpacing = sourceNameCs.letterSpacing;
      gs.color = targetNameCs?.color || sourceNameCs.color;
      gs.textAlign = sourceNameCs.textAlign;
      if (isMultiLineSourceName) {
        gs.display = "-webkit-box";
        gs.webkitBoxOrient = "vertical";
        gs.webkitLineClamp = (sourceNameCs.webkitLineClamp && sourceNameCs.webkitLineClamp !== "none") ? sourceNameCs.webkitLineClamp : "2";
        gs.whiteSpace = "normal";
        gs.overflowWrap = sourceNameCs.overflowWrap || "anywhere";
        gs.overflow = "hidden";
        gs.textOverflow = "ellipsis";
      } else {
        gs.display = "block";
        gs.whiteSpace = sourceNameCs.whiteSpace;
        gs.overflowWrap = sourceNameCs.overflowWrap;
        gs.overflow = sourceNameCs.overflow;
        gs.textOverflow = sourceNameCs.textOverflow;
      }
      gs.webkitFontSmoothing = "antialiased";
      gs.textRendering = "auto";
      target.append(ghost);
      titleGhostEl = ghost;

      titleGhostAnim = ghost.animate(ghostTransformFrames, { duration: dur, easing: "linear", fill: fillMode });
      childAnims.push(ghost.animate(opacityFrames, { duration: dur, easing: "linear", fill: fillMode }));
    }

    // -----------------------------------------------------------------------
    // -----------------------------------------------------------------------
    // Decomposed layout runners (preserving exact frame physics & closure state)
    // -----------------------------------------------------------------------
    function runContainerTransformOpen(canAlignName, canAlignWave) {
        flightPhase = "opening";
        source.classList.add("is-flight-source");

        const startRect = liveMorphState?.rect || takenRect || a;
        const startRad = liveMorphState ? liveMorphState.radius : slotRadius;
        const dist = Math.hypot(computeFlightStart(startRect, b).dx, computeFlightStart(startRect, b).dy);
        const travelRatio = liveMorphState ? Math.min(1, Math.max(0.35, dist / fullDist)) : 1;
        const dur = Math.round(baseDur * travelRatio);

        const nameSpec = canAlignName ? {
          startRect: liveMorphState?.nameRect || (takenRect
            ? { left: takenRect.left + (sNameRect.left - a.left), top: takenRect.top + (sNameRect.top - a.top), width: sNameRect.width, height: sNameRect.height }
            : sNameRect),
          endRect: tNameRect,
          targetRect: tNameRect,
          startScale: liveMorphState ? liveMorphState.nameScale : nameVisualScale,
          endScale: 1,
        } : null;

        const waveSpec = canAlignWave ? {
          startRect: liveMorphState?.waveRect || (takenRect
            ? { left: takenRect.left + (sWaveRect.left - a.left), top: takenRect.top + (sWaveRect.top - a.top), width: sWaveRect.width, height: sWaveRect.height }
            : sWaveRect),
          endRect: tWaveRect,
          targetRect: tWaveRect,
          startScale: liveMorphState ? liveMorphState.waveScale : waveVisualScale,
          endScale: 1,
        } : null;

        const morphSpec = {
          startRect,
          endRect: b,
          targetRect: b,
          startRadius: startRad,
          endRadius: focusRadius,
          nameSpec,
          ghostScaleBase: useNameFadeThrough ? nameVisualScale : 0,
          waveSpec,
          steps: 20,
        };
        activeMorph = morphSpec;
        const { cardFrames, nameFrames, ghostNameFrames, waveFrames } = buildSynchronizedMorphKeyframes(morphSpec);

        target.style.borderRadius = "0px";
        target.style.willChange = "transform, clip-path";

        for (const { el: c } of visibleSiblings) {
          const live = liveSiblingStates.get(c);
          const sOp = live ? live.opacity : 1;
          deckAnims.push(c.animate(
            [{ opacity: sOp }, { opacity: 0 }],
            { duration: Math.max(100, Math.round(145 * travelRatio)), easing: "ease-out", fill: "forwards" }
          ));
        }

        if (nameFrames) {
          targetName.style.transformOrigin = "0 0";
          targetName.style.willChange = useNameFadeThrough ? "transform, opacity" : "transform";
          childAnims.push(targetName.animate(nameFrames, { duration: dur, easing: "linear", fill: "none" }));
          if (useNameFadeThrough && ghostNameFrames) {
            const startOp = liveNameOpacity !== null ? liveNameOpacity : 0;
            const ghostStartOp = liveGhostOpacity !== null
              ? liveGhostOpacity
              : (liveNameOpacity !== null ? Math.min(1, Math.max(0, 1 - liveNameOpacity)) : 1);
            spawnLockedTitleGhost(
              ghostNameFrames,
              [
                { opacity: ghostStartOp, offset: 0 },
                { opacity: ghostStartOp * 0.52, offset: 0.18 },
                { opacity: 0, offset: 0.36 },
                { opacity: 0, offset: 1 },
              ],
              dur,
              "forwards"
            );
            childAnims.push(targetName.animate(
              liveNameOpacity !== null
                ? [
                    { opacity: startOp, offset: 0 },
                    { opacity: Math.max(startOp, 0.72), offset: 0.28 },
                    { opacity: 1, offset: 0.50 },
                    { opacity: 1, offset: 1 },
                  ]
                : [
                    { opacity: 0, offset: 0 },
                    { opacity: 0.12, offset: 0.10 },
                    { opacity: 0.72, offset: 0.26 },
                    { opacity: 1, offset: 0.48 },
                    { opacity: 1, offset: 1 },
                  ],
              { duration: dur, easing: "linear", fill: "none" }
            ));
          }
        }
        if (waveFrames) {
          targetWave.style.transformOrigin = "center";
          targetWave.style.willChange = "transform";
          childAnims.push(targetWave.animate(waveFrames, { duration: dur, easing: "linear", fill: "none" }));
        }

        const anim = target.animate(cardFrames, { duration: dur, easing: "linear", fill: "none" });
        flight = anim;
        anim.onfinish = () => {
          if (flight === anim) {
            flight = null;
            activeMorph = null;
            flightPhase = "open";
            removeTitleGhost();
            target.style.borderRadius = "";
            target.style.willChange = "";
            resetFocusChildStyles();
            childAnims = [];
          }
        };
        anim.oncancel = () => {
          if (flight === anim) flight = null;
        };
    }

    function runContainerTransformClose(canAlignName, canAlignWave) {
        flightPhase = "closing";
        if (stage) stage.classList.add("is-closing");
        source.classList.add("is-flight-source");

        const startRect = validReleaseRect || liveMorphState?.rect || b;
        const startRad = validReleaseRect ? focusRadius : (liveMorphState ? liveMorphState.radius : focusRadius);
        const dist = Math.hypot(computeFlightStart(startRect, a).dx, computeFlightStart(startRect, a).dy);
        const travelRatio = (validReleaseRect || liveMorphState)
          ? Math.min(1, Math.max(0.35, dist / fullDist))
          : 1;
        const dur = Math.round(baseDur * travelRatio);

        const releaseDx = validReleaseRect ? (validReleaseRect.left - b.left) : 0;
        const releaseDy = validReleaseRect ? (validReleaseRect.top - b.top) : 0;

        const nameSpec = canAlignName ? {
          startRect: validReleaseRect
            ? { left: tNameRect.left + releaseDx, top: tNameRect.top + releaseDy, width: tNameRect.width, height: tNameRect.height }
            : (liveMorphState?.nameRect || tNameRect),
          endRect: sNameRect,
          targetRect: tNameRect,
          startScale: validReleaseRect ? 1 : (liveMorphState ? liveMorphState.nameScale : 1),
          endScale: nameVisualScale,
        } : null;

        const waveSpec = canAlignWave ? {
          startRect: validReleaseRect
            ? { left: tWaveRect.left + releaseDx, top: tWaveRect.top + releaseDy, width: tWaveRect.width, height: tWaveRect.height }
            : (liveMorphState?.waveRect || tWaveRect),
          endRect: sWaveRect,
          targetRect: tWaveRect,
          startScale: validReleaseRect ? 1 : (liveMorphState ? liveMorphState.waveScale : 1),
          endScale: waveVisualScale,
        } : null;

        const morphSpec = {
          startRect,
          endRect: a,
          targetRect: b,
          startRadius: startRad,
          endRadius: slotRadius,
          nameSpec,
          ghostScaleBase: useNameFadeThrough ? nameVisualScale : 0,
          waveSpec,
          steps: 20,
        };
        activeMorph = morphSpec;
        const { cardFrames, nameFrames, ghostNameFrames, waveFrames } = buildSynchronizedMorphKeyframes(morphSpec);

        target.style.borderRadius = "0px";
        target.style.willChange = "transform, clip-path";

        for (const { el: c } of visibleSiblings) {
          const live = liveSiblingStates.get(c);
          const sOp = live ? live.opacity : 0;
          deckAnims.push(c.animate(
            [{ opacity: sOp }, { opacity: 1 }],
            { duration: dur, easing: ease, fill: "none" }
          ));
        }

        if (nameFrames) {
          targetName.style.transformOrigin = "0 0";
          targetName.style.willChange = useNameFadeThrough ? "transform, opacity" : "transform";
          childAnims.push(targetName.animate(nameFrames, { duration: dur, easing: "linear", fill: "forwards" }));
          if (useNameFadeThrough && ghostNameFrames) {
            const startOp = liveNameOpacity !== null ? liveNameOpacity : 1;
            const ghostStartOp = liveGhostOpacity !== null
              ? liveGhostOpacity
              : (liveNameOpacity !== null ? Math.min(1, Math.max(0, 1 - liveNameOpacity)) : 0);
            spawnLockedTitleGhost(
              ghostNameFrames,
              [
                { opacity: ghostStartOp, offset: 0 },
                { opacity: Math.max(ghostStartOp, 0.10), offset: 0.10 },
                { opacity: Math.max(ghostStartOp, 0.70), offset: 0.30 },
                { opacity: 1, offset: 0.52 },
                { opacity: 1, offset: 1 },
              ],
              dur,
              "forwards"
            );
            childAnims.push(targetName.animate(
              [
                { opacity: startOp, offset: 0 },
                { opacity: startOp * 0.88, offset: 0.08 },
                { opacity: startOp * 0.38, offset: 0.26 },
                { opacity: 0, offset: 0.44 },
                { opacity: 0, offset: 1 },
              ],
              { duration: dur, easing: "linear", fill: "forwards" }
            ));
          }
        }
        if (waveFrames) {
          targetWave.style.transformOrigin = "center";
          targetWave.style.willChange = "transform";
          childAnims.push(targetWave.animate(waveFrames, { duration: dur, easing: "linear", fill: "forwards" }));
        }

        const anim = target.animate(cardFrames, { duration: dur, easing: "linear", fill: "forwards" });
        flight = anim;
        const done = () => {
          if (flight !== anim) return;
          flight = null;
          activeMorph = null;
          flightPhase = "idle";
          flightCardId = null;
          source.classList.remove("is-flight-source");
          removeTitleGhost();
          flightSource = null;
          stage?.classList.remove("is-closing");
          // Release fill:forwards one frame after stage hides to prevent any end-frame flash
          cancelPendingCleanup();
          pendingCleanupRaf = requestAnimationFrame(() => {
            pendingCleanupRaf = 0;
            if (flightPhase !== "idle") return;
            target.style.opacity = "";
            target.style.transform = "";
            target.style.clipPath = "";
            target.style.borderRadius = "";
            target.style.willChange = "";
            resetFocusChildStyles();
            try { anim.cancel(); } catch (err) { console.warn("[NFCVault:motion.cancel]", err); }
            for (const ca of childAnims) ca.cancel();
            childAnims = [];
            for (const a2 of deckAnims) a2.cancel();
            deckAnims = [];
            chromeAnim?.cancel();
            chromeAnim = null;
          });
        };
        anim.onfinish = anim.oncancel = done;
    }

    function runStackDeckOpen() {
      flightPhase = "opening";
      source.classList.add("is-flight-source");

      const heroOrigin = takenRect || liveHeroRect;
      const startDelta = heroOrigin ? computeFlightStart(heroOrigin, b) : fullDelta;
      const travelRatio = liveHeroRect
        ? Math.min(1, Math.max(0.35, Math.hypot(startDelta.dx, startDelta.dy) / fullDist))
        : 1;
      const dur = Math.round(baseDur * travelRatio);

      if (masthead) {
        const mStartOp = liveMastheadState ? liveMastheadState.opacity : 1;
        const mStartY = liveMastheadState ? Math.round(liveMastheadState.ty) : 0;
        chromeAnim = masthead.animate(
          [
            { opacity: mStartOp, transform: `translate3d(0,${mStartY}px,0)` },
            { opacity: 0, transform: "translate3d(0,-10px,0)" },
          ],
          { duration: Math.max(55, Math.round(75 * travelRatio)), easing: "ease-out", fill: "forwards" }
        );
      }

      const sibDur = Math.max(120, Math.round(210 * travelRatio));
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
    }

    function runStackDeckClose() {
      flightPhase = "closing";
      if (stage) stage.classList.add("is-closing");
      target.style.opacity = "0";
      source.classList.remove("is-flight-source");

      const closeOrigin = validReleaseRect || liveHeroRect;
      const startDelta = closeOrigin
        ? computeFlightStart(closeOrigin, a)
        : { dx: -fullDelta.dx, dy: -fullDelta.dy };
      const travelRatio = closeOrigin
        ? Math.min(1, Math.max(0.35, Math.hypot(startDelta.dx, startDelta.dy) / fullDist))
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
          { duration: Math.max(100, Math.round(150 * travelRatio)), delay: 50, easing: ease, fill: "backwards" }
        );
      }

      for (const { el: c, rect: cr } of visibleSiblings) {
        const ody = Math.round(b.top - cr.top + 8);
        const live = liveSiblingStates.get(c);
        const sY = live ? Math.round(live.ty) : ody;
        const sScale = live ? live.scale : 0.96;
        const sOp = live ? live.opacity : 0.28;
        const sa = c.animate(
          [
            { transform: `translate3d(0,${sY}px,0) scale(${sScale})`, opacity: sOp, offset: 0 },
            { transform: `translate3d(0,${Math.round(sY * 0.84)}px,0) scale(${Math.min(1, sScale + 0.015)})`, opacity: Math.max(sOp, 0.95), offset: 0.14 },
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

    if (!isStack) {
      const canAlignName = Boolean(targetName && sNameRect && tNameRect && sNameRect.width > 0 && tNameRect.width > 0);
      const canAlignWave = Boolean(targetWave && sWaveRect && tWaveRect && sWaveRect.width > 0 && tWaveRect.width > 0);
      if (open) runContainerTransformOpen(canAlignName, canAlignWave);
      else runContainerTransformClose(canAlignName, canAlignWave);
      return;
    }

    if (open) runStackDeckOpen();
    else runStackDeckClose();
  }

  return { focus, clearFlight };
}
