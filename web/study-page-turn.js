// Paper page turns for the study spread. A turn runs as two compositor
// animations (old leaf lifts to the spine, new leaf lands from it) and leaves
// nothing behind once finished, so a resting spread has no running animations.

// Paper surface rect of the compact book, measured from the book FRAME (not
// page content, which streams in async and can be empty at turn time — the
// shell geometry module itself treats content-empty pages as unmeasurable,
// which used to silently skip whole turns). Same math as the compact branch
// of measureShellMetrics: the hinge is the page surface's left edge.
function compactPaperMetrics(book, wrap) {
  let left = book.offsetLeft;
  let top = book.offsetTop;
  let cur = book.offsetParent;
  while (cur && cur !== wrap) {
    left += cur.offsetLeft;
    top += cur.offsetTop;
    cur = cur.offsetParent;
  }
  const cs = getComputedStyle(book);
  const padL = parseFloat(cs.paddingLeft) || 0;
  const padR = parseFloat(cs.paddingRight) || 0;
  const padT = parseFloat(cs.paddingTop) || 0;
  const padB = parseFloat(cs.paddingBottom) || 0;
  return {
    leftX: left + padL,
    rightX: left + book.offsetWidth - padR,
    topY: top + padT,
    bottomY: top + book.offsetHeight - padB,
  };
}

// The bottom tab bar order is the book's page order on handset: 此刻 · 书架 ·
// 词汇 · 笔记 · 我的(settings). Turning direction follows the active bar order.
const VIEW_ORDER = ["now", "catalog", "vocabulary", "notes", "records", "children"];
const COMPACT_VIEW_ORDER = ["now", "catalog", "vocabulary", "notes", "settings", "records", "children"];
const HALF_MS = 260;
const PERSPECTIVE = "perspective(2400px)";

// Below the study-book.css 960px breakpoint the pages stack in one column,
// so there is no center spine to turn over: the handset turns the whole
// visible leaf like a pocket book page (see startCompactTurn).
const reducedMotion = () =>
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
const compactWidth = () => window.matchMedia?.("(max-width: 959px)").matches ?? false;

export function turnDirection(fromView, toView, { compact = false } = {}) {
  const order = compact ? COMPACT_VIEW_ORDER : VIEW_ORDER;
  const from = order.indexOf(fromView);
  const to = order.indexOf(toView);
  if (from < 0 || to < 0 || from === to) return 0;
  return to > from ? 1 : -1;
}

// Moves the content of a live page into a detached stand-in, so the old page
// can keep showing while the live page is redrawn underneath it. The live
// page's own paper background rides along, so the stand-in never shows a
// different color than the page it replaced.
function liftPage(page, side) {
  const leaf = document.createElement("div");
  leaf.className = "study-page study-turn-page";
  leaf.dataset.side = side;
  const paper = getComputedStyle(page).backgroundColor;
  if (paper && paper !== "rgba(0, 0, 0, 0)") leaf.style.backgroundColor = paper;
  leaf.append(...page.childNodes);
  for (const el of leaf.querySelectorAll("[id]")) el.removeAttribute("id");
  return leaf;
}

export function liftSpread(book) {
  if (!book || reducedMotion()) return null;
  const left = book.querySelector(".study-page-left");
  const right = book.querySelector(".study-page-right");
  if (!left || !right) return null;
  const stage = book.closest(".study-stage");
  return {
    left: liftPage(left, "left"),
    right: liftPage(right, "right"),
    // View styling hangs off context classes on the book/stage chain, so the
    // frozen leaf must carry them or it renders unstyled mid-turn.
    bookClass: book.className,
    stageClass: stage?.className ?? "",
  };
}

function place(el, live) {
  Object.assign(el.style, {
    position: "absolute",
    left: `${live.offsetLeft}px`,
    top: `${live.offsetTop}px`,
    width: `${live.offsetWidth}px`,
    height: `${live.offsetHeight}px`,
  });
}

function startTurn(shell, lifted, direction) {
  const forward = direction > 0;
  const stay = forward ? lifted.left : lifted.right;
  const turning = forward ? lifted.right : lifted.left;
  const landing = forward ? shell.left : shell.right;
  place(stay, forward ? shell.left : shell.right);
  place(turning, forward ? shell.right : shell.left);
  turning.style.transformOrigin = forward ? "left center" : "right center";

  const layer = document.createElement("div");
  layer.className = "study-turn-layer";
  layer.inert = true;
  layer.setAttribute("aria-hidden", "true");
  layer.append(stay, turning);
  shell.book.append(layer);

  landing.classList.add("is-landing");
  landing.style.transformOrigin = forward ? "right center" : "left center";
  const edge = forward ? 90 : -90;
  const lift = turning.animate(
    [
      { transform: `${PERSPECTIVE} rotateY(0deg)`, filter: "brightness(1)" },
      { transform: `${PERSPECTIVE} rotateY(${-edge}deg)`, filter: "brightness(0.82)" },
    ],
    { duration: HALF_MS, easing: "cubic-bezier(0.45, 0, 0.85, 0.55)", fill: "forwards" },
  );
  const land = landing.animate(
    [
      { transform: `${PERSPECTIVE} rotateY(${edge}deg)`, filter: "brightness(0.82)" },
      { transform: `${PERSPECTIVE} rotateY(0deg)`, filter: "brightness(1)" },
    ],
    { duration: HALF_MS, delay: HALF_MS, easing: "cubic-bezier(0.15, 0.45, 0.55, 1)", fill: "backwards" },
  );

  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    lift.cancel();
    land.cancel();
    layer.remove();
    landing.classList.remove("is-landing");
    landing.style.removeProperty("transform-origin");
  };
  Promise.all([lift.finished, land.finished]).then(finish, (err) => {
    if (err?.name !== "AbortError") throw err;
  });
  return { finish };
}

/* Compact pocket-book turn choreography.

   Physical model: the handset book is bound along its LEFT spine, in both
   directions. Turning forward lifts the leaf you were reading off the left
   spine and carries it offscreen to the left (as if pressing it into the
   left stack). Turning back picks the destination leaf out of the left
   stack: it enters nearly folded away at the spine and settles flat over
   the old page. Both directions therefore rotate around the SAME left
   hinge — the leaf never swings around the screen's right edge.

   Geometry: the leaf is exactly the SVG paper surface — measured with the
   same measureShellMetrics the shell itself uses — so at rest the snapshot
   is pixel-identical to the live page (zero jump when it appears or
   disappears). The layer lives in .study-book-wrap (which does not scroll),
   and the content clone inside the leaf is shifted by the live scroll
   offset so a scrolled page freezes exactly as it looked.

   Material: the paper color comes from var(--book-paper) through CSS, never
   a hardcoded hex, so sepia and night themes never "change color" mid-turn.
   Lighting (spine shade, travelling cast shadow, leaf specular) is driven
   from one arc table so every light cue stays locked to the leaf angle. */
const COMPACT_MS = 560;
const COMPACT_MS_KEY = "easysink.debug.compactTurnMs";
const COMPACT_FWD_EASING = "cubic-bezier(0.36, 0.08, 0.56, 1)";
const COMPACT_REV_EASING = "cubic-bezier(0.34, 0.22, 0.42, 1)";

export function getCompactTurnMs() {
  try {
    const raw = Number(window.localStorage?.getItem(COMPACT_MS_KEY));
    if (Number.isFinite(raw) && raw >= 150 && raw <= 4000) return Math.round(raw);
  } catch { /* storage unavailable */ }
  return COMPACT_MS;
}

export function setCompactTurnMs(ms) {
  const clamped = Math.max(150, Math.min(4000, Math.round(Number(ms) || COMPACT_MS)));
  try {
    window.localStorage?.setItem(COMPACT_MS_KEY, String(clamped));
  } catch { /* storage unavailable */ }
  return clamped;
}
// Traveling-wave flexible paper curl: 12 slices let a genuine C-shaped bend
// wave roll smoothly across the sheet from fore-edge to spine, revealing the
// shaded paper back face mid-turn (instead of swinging a rigid plank).
const COMPACT_SEGMENTS = 12;
const COMPACT_SAMPLE_COUNT = 12;

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

// World angle (degrees) of the paper at normalized position s in [0, 1]
// (0 = left spine, 1 = right free edge) at turn progress p in [0, 1].
// The spine half stays calm and un-squished while the free edge peels up and
// curls past 90deg (up to 154deg), exposing the warm sunlit paper back face
// as the bend wave rolls across the screen all the way to p ~ 0.96.
function compactWorldAngle(s, p) {
  if (p <= 0.0001) return 0;
  const waveCenter = 1.08 - p * 1.16;
  const halfWidth = 0.42 + 0.1 * Math.sin(p * Math.PI);
  const u = smoothstep(waveCenter - halfWidth, waveCenter + halfWidth, s);
  const maxAng = 154 * smoothstep(0, 0.28, p);
  const spineLift = 104 * smoothstep(0.54, 1, p);
  return Math.max(0, Math.min(160, Math.max(u * maxAng, spineLift * (1 - 0.35 * s))));
}

function stripIds(root) {
  root.removeAttribute("id");
  for (const el of root.querySelectorAll("[id]")) el.removeAttribute("id");
  return root;
}

function cloneCompactBook(book) {
  // Deep-clone the live .study-book element itself: class fidelity is what
  // makes the frozen leaf indistinguishable from the live page. View styles
  // hang off context classes on the book/stage chain (the handset home's
  // raised leaf needs .is-handset-home on an ancestor), so cloning bare
  // pages loses the entire visual design — the chain must ride along.
  const clone = stripIds(book.cloneNode(true));
  const stage = book.closest(".study-stage");
  clone.className = `study-turn-bookclone ${book.className} ${stage?.className ?? ""}`;
  for (const page of clone.querySelectorAll(".study-turn-page")) {
    page.classList.remove("study-turn-page");
    page.removeAttribute("data-side");
  }
  return clone;
}

function compactContentClone(lifted) {
  // The lift stand-ins carry the live pages' children (moved out before the
  // redraw). Rebuild a book-class container around them so view styling that
  // hangs off the book/stage chain (study-book-catalog, is-handset-home, …)
  // resolves exactly as it did on the live spread.
  const clone = document.createElement("div");
  clone.className = `study-turn-bookclone ${lifted.bookClass ?? ""} ${lifted.stageClass ?? ""}`;
  for (const key of ["left", "right"]) {
    const standin = lifted[key];
    if (!standin) continue;
    stripIds(standin);
    standin.className = `study-page study-page-${standin.dataset.side || key}`;
    standin.removeAttribute("data-side");
    clone.append(standin);
  }
  return clone;
}

// Builds the chained-curl leaf: a chain of rigid slices, each hinged to its
// spine-side neighbor. Slice 0 roots at the book spine; slice k rotates a
// small extra angle beyond slice k-1, which reads as continuous paper flex.
// Every slice carries a clipped copy of the content sheet on its front face
// (negative x-offset shows exactly this slice's band) and blank paper on its
// back. Returns { hinge, rotators, shades, sheens }.
function buildCurlLeaf(contentCloneFactory, metrics, scrollTop) {
  const paperW = metrics.rightX - metrics.leftX;
  const paperH = metrics.bottomY - metrics.topY;
  // Exact integer slice boundaries prevent Chromium from accumulating
  // fractional subpixel snapping drift across nested preserve-3d layers
  // (which otherwise snaps text 2-4px sideways when the turn layer unmounts).
  const bounds = [];
  for (let k = 0; k <= COMPACT_SEGMENTS; k++) {
    bounds.push(Math.round((paperW * k) / COMPACT_SEGMENTS));
  }

  let parent = null;
  let first = null;
  const rotators = [];
  const shadesL = [];
  const shadesR = [];
  const sheensL = [];
  const sheensR = [];
  const backShadesL = [];
  const backShadesR = [];
  const backSheensL = [];
  const backSheensR = [];
  let edgeRim = null;
  let backFlapShadow = null;
  for (let k = 0; k < COMPACT_SEGMENTS; k++) {
    const x0 = bounds[k];
    const x1 = bounds[k + 1];
    const w = x1 - x0;
    const isLast = k === COMPACT_SEGMENTS - 1;

    const rot = document.createElement("div");
    rot.className = "study-turn-seg";
    // Interior slices overhang 1px into their right neighbor to seal subpixel
    // hairline cracks at sharp 15-20deg C-curl joints; the final slice stops
    // at exact paperW so the free edge never overhangs when settled flat.
    rot.style.width = isLast ? `${w}px` : `${w + 1}px`;
    rot.style.height = `${paperH}px`;
    const winX = `${-(x0 + metrics.leftX)}px ${-metrics.topY}px`;
    const bgSize = `${paperW}px ${paperH}px, ${paperW}px ${paperH}px, 128px 128px, 256px 128px`;
    const bgPos = `${winX}, ${winX}, ${winX}, ${winX}`;
    if (k > 0) {
      rot.style.left = `${x0 - bounds[k - 1]}px`;
    }
    rotators.push(rot);

    // Front face: clipped content slice.
    const frontClip = document.createElement("div");
    frontClip.className = "study-turn-segface is-front";
    if (k === 0) frontClip.classList.add("is-spine-end");
    if (isLast) frontClip.classList.add("is-free-end");
    const slice = document.createElement("div");
    slice.className = "study-turn-sheet";
    const content = contentCloneFactory();
    const inner = document.createElement("div");
    inner.className = "study-turn-slice-inner";
    inner.style.width = `${paperW}px`;
    inner.style.height = `${paperH}px`;
    inner.style.transform = `translate(${-x0}px, ${scrollTop ? -scrollTop : 0}px)`;
    inner.append(content);
    slice.append(inner);

    // C0-continuous linear-ramp shading across each slice: left & right
    // opposing gradients whose opacities match the exact left/right joint
    // angles, eliminating sawtooth / Venetian-blind steps between slices.
    const shadeL = document.createElement("div");
    shadeL.className = "study-turn-segshade is-left";
    const shadeR = document.createElement("div");
    shadeR.className = "study-turn-segshade is-right";
    const sheenL = document.createElement("div");
    sheenL.className = "study-turn-segsheen is-left";
    const sheenR = document.createElement("div");
    sheenR.className = "study-turn-segsheen is-right";
    frontClip.style.backgroundSize = bgSize;
    frontClip.style.backgroundPosition = bgPos;
    frontClip.append(slice, shadeL, shadeR, sheenL, sheenR);
    shadesL.push(shadeL);
    shadesR.push(shadeR);
    sheensL.push(sheenL);
    sheensR.push(sheenR);

    if (isLast) {
      edgeRim = document.createElement("div");
      edgeRim.className = "study-turn-edge-rim";
      rot.append(edgeRim);
    }

    // Back face: warm cotton reverse of the page, revealed as outer slices
    // curl past 90deg. Slightly wider on interior seams (-0.8px/+0.8px) so
    // sharp C-curl joints never open hairline cracks, with full-width C0
    // cylindrical lighting gradients (zero unshaded seam strips).
    const backClip = document.createElement("div");
    backClip.className = "study-turn-segface is-back";
    if (k === 0) backClip.classList.add("is-spine-end");
    if (isLast) backClip.classList.add("is-free-end");
    if (k > 0) backClip.style.left = "-0.8px";
    if (!isLast) backClip.style.right = "-0.8px";
    backClip.style.backgroundSize = "128px 128px, 256px 128px";
    backClip.style.backgroundPosition = `${winX}, ${winX}`;
    const bShadeL = document.createElement("div");
    bShadeL.className = "study-turn-backshade is-left";
    const bShadeR = document.createElement("div");
    bShadeR.className = "study-turn-backshade is-right";
    const bSheenL = document.createElement("div");
    bSheenL.className = "study-turn-backsheen is-left";
    const bSheenR = document.createElement("div");
    bSheenR.className = "study-turn-backsheen is-right";
    backShadesL.push(bShadeL);
    backShadesR.push(bShadeR);
    backSheensL.push(bSheenL);
    backSheensR.push(bSheenR);
    backClip.append(bShadeL, bShadeR, bSheenL, bSheenR);
    if (isLast) {
      backFlapShadow = document.createElement("div");
      backFlapShadow.className = "study-turn-back-rim";
      rot.append(backFlapShadow);
    }

    rot.append(backClip, frontClip);
    if (parent) parent.append(rot);
    else first = rot;
    parent = rot;
  }
  return {
    hinge: first,
    rotators,
    shadesL,
    shadesR,
    sheensL,
    sheensR,
    backShadesL,
    backShadesR,
    backSheensL,
    backSheensR,
    edgeRim,
    backFlapShadow,
  };
}

function startCompactTurn(shell, lifted, direction) {
  const wrap = shell.book.parentElement;
  const metrics = wrap ? compactPaperMetrics(shell.book, wrap) : null;
  if (!wrap || !metrics) return { finish() {} };
  const forward = direction > 0;
  const bookEl = shell.book;

  const paperW = metrics.rightX - metrics.leftX;
  const paperH = metrics.bottomY - metrics.topY;

  // Content of the LEAF: forward shows the view we are leaving; reverse
  // shows the view we are arriving at (cloned live, since it is already
  // rendered underneath). Content of the UNDER layer: forward leaves the
  // live new page visible; reverse must keep the old view visible while the
  // new leaf settles over it, so the old content is re-frozen underneath.
  const leafContent = forward ? compactContentClone(lifted) : cloneCompactBook(bookEl);
  const scrollTop = bookEl.scrollTop;
  leafContent.style.transform = scrollTop ? `translateY(${-scrollTop}px)` : "";

  const under = document.createElement("div");
  under.className = "study-turn-under is-compact";
  under.dataset.turnDir = forward ? "front" : "back";
  under.inert = true;
  under.setAttribute("aria-hidden", "true");
  const spineShade = document.createElement("div");
  spineShade.className = "turn-spine-shade";
  under.append(spineShade);
  const shadow = document.createElement("div");
  shadow.className = "turn-shadow";
  under.append(shadow);
  if (!forward) {
    const frozen = compactContentClone(lifted);
    frozen.style.transform = scrollTop ? `translateY(${-scrollTop}px)` : "";
    frozen.classList.add("is-frozen-under");
    under.prepend(frozen);
  }
  Object.assign(under.style, {
    left: `${metrics.leftX}px`,
    top: `${metrics.topY}px`,
    width: `${paperW}px`,
    height: `${paperH}px`,
  });

  const layer = document.createElement("div");
  layer.className = "study-turn-layer is-compact";
  layer.inert = true;
  layer.setAttribute("aria-hidden", "true");
  // The perspective lives on a STATIC frame at the paper origin: every 3D
  // descendant is projected against that one vanishing point, so a leaf
  // standing over the spine stays in the viewer's eye exactly where a
  // physical page would. (A perspective inside the animated transform
  // instead re-centers the projection on the moving leaf and sweeps the
  // standing page offscreen.)
  // The perspective frame is a paper-rect-sized box anchored at the paper
  // origin: descendants may legally render OUTSIDE it (a standing leaf
  // sweeps left), and the frame itself never clips.
  Object.assign(layer.style, {
    position: "absolute",
    left: `${metrics.leftX}px`,
    top: `${metrics.topY}px`,
    width: `${paperW}px`,
    height: `${paperH}px`,
    perspective: "5400px",
    perspectiveOrigin: "50% 50%",
    overflow: "visible",
    pointerEvents: "none",
  });

  const leafFactory = () => leafContent.cloneNode(true);
  const {
    hinge,
    rotators,
    shadesL,
    shadesR,
    sheensL,
    sheensR,
    backShadesL,
    backShadesR,
    backSheensL,
    backSheensR,
    edgeRim,
    backFlapShadow,
  } = buildCurlLeaf(leafFactory, metrics, 0);
  hinge.style.left = "0px";
  layer.append(hinge);
  wrap.append(under, layer);

  // Once the underlying view scrolls, the frozen snapshot no longer lines
  // up with the live page: settle the turn immediately instead of lying.
  const settleOnScroll = () => finish();
  bookEl.addEventListener("scroll", settleOnScroll, { once: true });

  // Precompute traveling-wave slice angles & projected ridge X for each sample.
  const rawSamples = [];
  for (let i = 0; i <= COMPACT_SAMPLE_COUNT; i++) {
    const p = i / COMPACT_SAMPLE_COUNT;
    const midAngles = [];
    const edgeAngles = [];
    for (let k = 0; k <= COMPACT_SEGMENTS; k++) {
      edgeAngles.push(compactWorldAngle(k / COMPACT_SEGMENTS, p));
    }
    let x = 0;
    let xRidge = 0;
    for (let k = 0; k < COMPACT_SEGMENTS; k++) {
      const th = compactWorldAngle((k + 0.5) / COMPACT_SEGMENTS, p);
      midAngles.push(th);
      x += Math.cos((th * Math.PI) / 180) / COMPACT_SEGMENTS;
      if (x > xRidge) xRidge = x;
    }
    rawSamples.push({ p, midAngles, edgeAngles, xRidge: Math.max(0, Math.min(1, xRidge)) });
  }
  const samples = forward
    ? rawSamples.map((s) => ({ ...s, offset: s.p }))
    : [...rawSamples].reverse().map((s) => ({ ...s, offset: 1 - s.p }));
  const timing = {
    duration: getCompactTurnMs(),
    easing: forward ? COMPACT_FWD_EASING : COMPACT_REV_EASING,
    fill: "forwards",
  };
  const anims = [];

  // Front-face diffuse shade & matte highlight (theta in [0, 90deg]).
  const frontShadeOp = (theta) => {
    const frontness = Math.max(0, Math.cos((Math.min(theta, 90) * Math.PI) / 180));
    return ((1 - frontness) * 0.24).toFixed(3);
  };
  const frontSheenOp = (theta) => {
    const rad = (Math.min(theta, 90) * Math.PI) / 180;
    return (Math.max(0, Math.sin(rad)) * Math.max(0, Math.cos(rad)) * 2 * 0.2).toFixed(3);
  };
  // Back-face cylindrical shading (theta in [90, 162deg]):
  // Notice backClip is rotated 180deg around Y, so its CSS left edge corresponds
  // to the slice's right edge (edgeAngles[k+1]) and its CSS right edge to
  // edgeAngles[k]. Deep warm crease near 92deg, sunlit crown near 135-155deg.
  const backShadeOp = (theta) => {
    if (theta <= 90) return "0.340";
    const backness = Math.max(0, -Math.cos((theta * Math.PI) / 180)); // 0 at 90deg -> 0.91 at 156deg
    return ((1 - backness) * 0.36 + 0.04).toFixed(3);
  };
  const backSheenOp = (theta) => {
    if (theta <= 90) return "0.000";
    const t = Math.max(0, Math.min(1, (theta - 102) / 48)); // peaks softly around 126-148deg
    return (Math.sin(t * Math.PI) * 0.28).toFixed(3);
  };

  for (let k = 0; k < COMPACT_SEGMENTS; k++) {
    const keys = samples.map(({ offset, midAngles }) => {
      const deg = k === 0 ? midAngles[0] : midAngles[k] - midAngles[k - 1];
      return { transform: `rotateY(${-deg.toFixed(3)}deg)`, offset };
    });
    anims.push(rotators[k].animate(keys, timing));

    anims.push(shadesL[k].animate(
      samples.map(({ offset, edgeAngles }) => ({ opacity: frontShadeOp(edgeAngles[k]), offset })),
      timing,
    ));
    anims.push(shadesR[k].animate(
      samples.map(({ offset, edgeAngles }) => ({ opacity: frontShadeOp(edgeAngles[k + 1]), offset })),
      timing,
    ));
    anims.push(sheensL[k].animate(
      samples.map(({ offset, edgeAngles }) => ({ opacity: frontSheenOp(edgeAngles[k]), offset })),
      timing,
    ));
    anims.push(sheensR[k].animate(
      samples.map(({ offset, edgeAngles }) => ({ opacity: frontSheenOp(edgeAngles[k + 1]), offset })),
      timing,
    ));

    // Back-face gradients are mirrored horizontally by rotateY(180deg), so
    // is-left sits at edgeAngles[k+1] and is-right sits at edgeAngles[k].
    anims.push(backShadesL[k].animate(
      samples.map(({ offset, edgeAngles }) => ({ opacity: backShadeOp(edgeAngles[k + 1]), offset })),
      timing,
    ));
    anims.push(backShadesR[k].animate(
      samples.map(({ offset, edgeAngles }) => ({ opacity: backShadeOp(edgeAngles[k]), offset })),
      timing,
    ));
    anims.push(backSheensL[k].animate(
      samples.map(({ offset, edgeAngles }) => ({ opacity: backSheenOp(edgeAngles[k + 1]), offset })),
      timing,
    ));
    anims.push(backSheensR[k].animate(
      samples.map(({ offset, edgeAngles }) => ({ opacity: backSheenOp(edgeAngles[k]), offset })),
      timing,
    ));
  }

  // Forward: dissolve the off-spine sliver as the curl clears the left spine.
  // Reverse: fade in cleanly at the spine; once laid 100% flat (offset 0.93),
  // drop the frozen old underlay and cross-dissolve over 20ms onto the live page.
  anims.push(layer.animate(
    forward
      ? [{ opacity: "1", offset: 0 }, { opacity: "1", offset: 0.86 }, { opacity: "0", offset: 1 }]
      : [
          { opacity: "0", offset: 0 },
          { opacity: "1", offset: 0.08 },
          { opacity: "1", offset: 0.94 },
          { opacity: "0", offset: 1 },
        ],
    timing,
  ));
  if (!forward) {
    anims.push(under.animate(
      [
        { opacity: "1", offset: 0 },
        { opacity: "1", offset: 0.92 },
        { opacity: "0", offset: 0.94 },
        { opacity: "0", offset: 1 },
      ],
      timing,
    ));
  }

  if (edgeRim) {
    anims.push(edgeRim.animate(
      samples.map(({ offset, p }) => {
        const lift = Math.sin(p * Math.PI);
        return { opacity: String(Math.min(1, lift * 1.4).toFixed(3)), offset };
      }),
      timing,
    ));
  }
  if (backFlapShadow) {
    anims.push(backFlapShadow.animate(
      samples.map(({ offset, midAngles, p }) => {
        const tipDeg = midAngles[COMPACT_SEGMENTS - 1];
        const show = tipDeg > 94 ? Math.min(1, (tipDeg - 94) / 36) * Math.sin(p * Math.PI) : 0;
        return { opacity: String(show.toFixed(3)), offset };
      }),
      timing,
    ));
  }

  // Spine valley deepens while the curl sweeps toward the binding edge.
  anims.push(spineShade.animate(
    samples.map(({ offset, p }) => {
      const lift = Math.sin(p * Math.PI);
      return { opacity: String((lift * 0.55).toFixed(3)), offset };
    }),
    timing,
  ));

  // Cast shadow tracks the rolling curl RIDGE (outermost X where paper leaves
  // contact with the newly revealed page underneath), not the curled-back tip.
  anims.push(shadow.animate(
    samples.map(({ offset, xRidge, p }) => {
      const lift = Math.sin(p * Math.PI);
      const tx = xRidge * paperW - 14;
      return {
        transform: `translateX(${tx.toFixed(1)}px)`,
        opacity: String((lift * 0.85).toFixed(3)),
        offset,
      };
    }),
    timing,
  ));

  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    for (const a of anims) a.cancel();
    layer.remove();
    under.remove();
    bookEl.removeEventListener("scroll", settleOnScroll);
  };
  anims[0].finished.then(finish, (err) => {
    if (err?.name !== "AbortError") throw err;
  });
  return { finish };
}

/**
 * One turn at a time per spread: a new turn (or leaving the route) settles the
 * previous one immediately instead of stacking layers.
 */
export function createPageTurner(shell, scope, initial = null) {
  let current = null;
  let disposed = false;
  let pendingInitial = false;
  const play = (lifted, direction) => {
    current?.finish();
    if (!lifted || !direction) {
      current = null;
    } else if (compactWidth()) {
      current = startCompactTurn(shell, lifted, direction);
    } else {
      current = startTurn(shell, lifted, direction);
    }
  };
  scope?.cleanup(() => {
    disposed = true;
    pendingInitial = false;
    current?.finish();
  });
  if (initial) {
    if (compactWidth()) {
      // Views like catalog/notes/vocabulary populate shell.left/right
      // synchronously right after mountStudyBook returns. Deferring the
      // compact snapshot to a microtask still runs before the first paint
      // while ensuring reverse turns capture the populated destination page.
      pendingInitial = true;
      queueMicrotask(() => {
        if (disposed || !pendingInitial) return;
        pendingInitial = false;
        play(initial.lifted, initial.direction);
      });
    } else {
      play(initial.lifted, initial.direction);
    }
  }
  return {
    turn(direction, redraw) {
      pendingInitial = false;
      current?.finish();
      const lifted = direction ? liftSpread(shell.book) : null;
      redraw();
      play(lifted, direction);
    },
  };
}
