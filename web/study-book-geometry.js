/**
 * Responsive SVG geometry engine for EasySink's Book-within-a-Book ("书中之书") shell.
 *
 * Physical layering aligned to live untransformed `.study-book-wrap` metrics:
 *   - Layer 1 (`is-decks`, z:0): Linen-woven hardcover board with 3D bevel & dual desk shadow,
 *     sewn spine foot + top/bottom woven headbands, 10-leaf signature-grouped left page block,
 *     and open left page (exact `var(--book-paper)` + cylindrical arch lighting & bottom curl).
 *   - Layer 2 (`is-inactive`, z:1): 10-leaf right page block physically interleaved with
 *     inactive die-cut tabs ordered by depth from the open spread (`d = |i - activeIndex|`),
 *     so deeper tabs sit beneath shallower sheets/tabs and slide out from between real leaves.
 *   - Layer 3 (`is-active-page`, z:2): Single closed Bezier path uniting the open right page
 *     and active die-cut ear (0px seam), clipped sunlit bevel highlight, cylindrical arch
 *     catchlight, bottom curl, and center sewn spine valley.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

const TAB_PROGRESS = {
  now: 0.12,
  catalog: 0.28,
  notes: 0.48,
  vocabulary: 0.66,
  records: 0.82,
  children: 0.94,
  settings: 0.5,
};

const DECK_LAYERS = 10;
const DECK_MAX_X = 11.2;
const DECK_MAX_Y = 10.2;
const SIGNATURE_LEAVES = new Set([3, 6, 9]);
const TAB_TUCK_IN = 16;
const CORNER_R = 13;

function el(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v != null) node.setAttribute(k, String(v));
  }
  return node;
}

function n(v) {
  return Number(v.toFixed(2));
}

function spineCurveSpan(pageWidth) {
  return Math.min(156, Math.max(52, pageWidth * 0.28));
}

function deckOffset(layer, scaleX = 1, scaleY = 1) {
  const t = layer / DECK_LAYERS;
  // Slightly tighter spacing near the open top sheet, fanning subtly toward the cover board.
  const easedX = Math.pow(t, 1.06);
  const easedY = Math.pow(t, 1.04);
  return {
    ox: easedX * DECK_MAX_X * scaleX,
    oy: easedY * DECK_MAX_Y * scaleY,
  };
}

/**
 * Closed SVG path for the left page (or a left deck leaf shifted outward/downward).
 * Includes a subtle seagull-wing arch rising out of the sewn spine dip.
 */
export function buildLeftPagePath(m, offsetX = 0, offsetY = 0) {
  const lx = m.leftX - offsetX;
  const ty = m.topY + offsetY * 0.42;
  const by = m.bottomY + offsetY;
  const r = Math.min(CORNER_R, Math.max(6, (by - ty) * 0.08));
  const span = Math.min(spineCurveSpan(m.spineX - lx), Math.max(0, m.spineX - lx - r));
  const swell = offsetY === 0 ? 1.4 : Math.max(0.3, 1.4 - offsetY * 0.1);
  const spineTop = m.topY + 6.5 + offsetY * 0.34;
  const spineBottom = m.bottomY + 4 + offsetY * 0.66;

  return [
    `M ${n(m.spineX)} ${n(spineTop)}`,
    `C ${n(m.spineX - span * 0.16)} ${n(ty - swell)}, ${n(m.spineX - span * 0.56)} ${n(ty - swell * 0.4)}, ${n(m.spineX - span)} ${n(ty)}`,
    `L ${n(lx + r)} ${n(ty)}`,
    `Q ${n(lx)} ${n(ty)} ${n(lx)} ${n(ty + r)}`,
    `L ${n(lx)} ${n(by - r)}`,
    `Q ${n(lx)} ${n(by)} ${n(lx + r)} ${n(by)}`,
    `L ${n(m.spineX - span)} ${n(by)}`,
    `C ${n(m.spineX - span * 0.52)} ${n(by - swell * 0.3)}, ${n(m.spineX - span * 0.16)} ${n(by - 2.6)}, ${n(m.spineX)} ${n(spineBottom)}`,
    "Z",
  ].join(" ");
}

/**
 * Closed SVG path for a right page / deck leaf without an ear.
 */
export function buildRightDeckPath(m, offsetX = 0, offsetY = 0) {
  const rx = m.rightX + offsetX;
  const ty = m.topY + offsetY * 0.46;
  const by = m.bottomY + offsetY;
  const r = Math.min(CORNER_R, Math.max(6, (by - ty) * 0.08));
  const span = spineCurveSpan(rx - m.spineX);
  const swell = offsetY === 0 ? 1.4 : Math.max(0.3, 1.4 - offsetY * 0.1);
  const spineTop = m.topY + 6.5 + offsetY * 0.34;
  const spineBottom = m.bottomY + 4 + offsetY * 0.66;

  return [
    `M ${n(m.spineX)} ${n(spineTop)}`,
    `C ${n(m.spineX + span * 0.16)} ${n(ty - swell)}, ${n(m.spineX + span * 0.56)} ${n(ty - swell * 0.4)}, ${n(m.spineX + span)} ${n(ty)}`,
    `L ${n(rx - r)} ${n(ty)}`,
    `Q ${n(rx)} ${n(ty)} ${n(rx)} ${n(ty + r)}`,
    `L ${n(rx)} ${n(by - r)}`,
    `Q ${n(rx)} ${n(by)} ${n(rx - r)} ${n(by)}`,
    `L ${n(m.spineX + span)} ${n(by)}`,
    `C ${n(m.spineX + span * 0.52)} ${n(by - swell * 0.3)}, ${n(m.spineX + span * 0.16)} ${n(by - 2.6)}, ${n(m.spineX)} ${n(spineBottom)}`,
    "Z",
  ].join(" ");
}

function tabCurveParams(m, tab, rootX, extraProtrude = 0) {
  const rx = rootX;
  const tx = m.rightX + tab.protrude + extraProtrude;
  const y1 = tab.y;
  const y2 = tab.y + tab.h;
  const rawS = Math.min(13, Math.max(9, tab.h * 0.17));
  const topClear = Math.max(0, y1 - (m.topY + CORNER_R + 2));
  const bottomClear = Math.max(0, m.bottomY - CORNER_R - 2 - y2);
  const sTop = Math.min(rawS, topClear);
  const sBot = Math.min(rawS, bottomClear);
  const taper = Math.min(4.5, tab.h * 0.065);
  const tr = Math.min(14, Math.max(9, (tab.h - taper * 2) * 0.24));
  const shoulderX = Math.min(12.5, Math.max(8, (tx - rx) * 0.23));
  return { rx, tx, y1, y2, sTop, sBot, taper, tr, shoulderX };
}

/**
 * Single closed Bezier path uniting the open right page with its active die-cut tab (0px seam).
 */
export function buildUnifiedRightPagePath(m, activeTab) {
  if (!activeTab) return buildRightDeckPath(m, 0, 0);

  const { rx, tx, y1, y2, sTop, sBot, taper, tr, shoulderX } = tabCurveParams(m, activeTab, m.rightX, 2);
  const ty = m.topY;
  const by = m.bottomY;
  const r = Math.min(CORNER_R, Math.max(6, (by - ty) * 0.08));
  const span = spineCurveSpan(rx - m.spineX);
  const swell = 1.4;
  const spineTop = ty + 6.5;
  const spineBottom = by + 4;

  return [
    `M ${n(m.spineX)} ${n(spineTop)}`,
    `C ${n(m.spineX + span * 0.16)} ${n(ty - swell)}, ${n(m.spineX + span * 0.56)} ${n(ty - swell * 0.4)}, ${n(m.spineX + span)} ${n(ty)}`,
    `L ${n(rx - r)} ${n(ty)}`,
    `Q ${n(rx)} ${n(ty)} ${n(rx)} ${n(ty + r)}`,
    `L ${n(rx)} ${n(y1 - sTop)}`,
    `C ${n(rx)} ${n(y1 - sTop * 0.35)}, ${n(rx + shoulderX * 0.32)} ${n(y1)}, ${n(rx + shoulderX)} ${n(y1 + taper * 0.45)}`,
    `L ${n(tx - tr)} ${n(y1 + taper)}`,
    `Q ${n(tx)} ${n(y1 + taper + 1)} ${n(tx)} ${n(y1 + taper + tr)}`,
    `L ${n(tx)} ${n(y2 - taper - tr)}`,
    `Q ${n(tx)} ${n(y2 - taper - 1)} ${n(tx - tr)} ${n(y2 - taper)}`,
    `L ${n(rx + shoulderX)} ${n(y2 - taper * 0.45)}`,
    `C ${n(rx + shoulderX * 0.32)} ${n(y2)}, ${n(rx)} ${n(y2 + sBot * 0.35)}, ${n(rx)} ${n(y2 + sBot)}`,
    `L ${n(rx)} ${n(by - r)}`,
    `Q ${n(rx)} ${n(by)} ${n(rx - r)} ${n(by)}`,
    `L ${n(m.spineX + span)} ${n(by)}`,
    `C ${n(m.spineX + span * 0.52)} ${n(by - swell * 0.3)}, ${n(m.spineX + span * 0.16)} ${n(by - 2.6)}, ${n(m.spineX)} ${n(spineBottom)}`,
    "Z",
  ].join(" ");
}

/**
 * Closed SVG path for an inactive die-cut tab anchored to its physical deck leaf (`rootX`).
 */
export function buildInactiveTabPath(m, tab, rootX = m.rightX) {
  const { rx, tx, y1, y2, sTop, sBot, taper, tr, shoulderX } = tabCurveParams(m, tab, rootX, 0);
  const tuckX = m.rightX - TAB_TUCK_IN;

  return [
    `M ${n(tuckX)} ${n(y1 - sTop)}`,
    `L ${n(rx)} ${n(y1 - sTop)}`,
    `C ${n(rx)} ${n(y1 - sTop * 0.35)}, ${n(rx + shoulderX * 0.32)} ${n(y1)}, ${n(rx + shoulderX)} ${n(y1 + taper * 0.45)}`,
    `L ${n(tx - tr)} ${n(y1 + taper)}`,
    `Q ${n(tx)} ${n(y1 + taper + 1)} ${n(tx)} ${n(y1 + taper + tr)}`,
    `L ${n(tx)} ${n(y2 - taper - tr)}`,
    `Q ${n(tx)} ${n(y2 - taper - 1)} ${n(tx - tr)} ${n(y2 - taper)}`,
    `L ${n(rx + shoulderX)} ${n(y2 - taper * 0.45)}`,
    `C ${n(rx + shoulderX * 0.32)} ${n(y2)}, ${n(rx)} ${n(y2 + sBot * 0.35)}, ${n(rx)} ${n(y2 + sBot)}`,
    `L ${n(tuckX)} ${n(y2 + sBot)}`,
    "Z",
  ].join(" ");
}

/**
 * Ensure the singleton SVG `<defs>` node exists outside `#app`.
 * Keeping `<defs>` stable across route swaps avoids WebKit paint-server cache
 * invalidation when `#app.innerHTML` is replaced on tab switches.
 */
export function ensureShellDefs() {
  const existing = document.getElementById("es-book-shell-defs");
  if (existing) return existing;
  const svg = el("svg", {
    id: "es-book-shell-defs",
    class: "study-shell-defs",
    width: "0",
    height: "0",
    "aria-hidden": "true",
    focusable: "false",
  });
  svg.innerHTML = `<defs>
    <!-- Cotton paper grain for the open page: fractal noise at whisper alpha,
       tiled over the paper fill so the sheet reads as cotton stock instead of
       a flat digital white. Painted INSIDE the SVG paper layer because that
       layer is opaque and paints above any CSS background on the HTML book. -->
    <!-- Cotton tooth tiles: pre-rendered PNG noise (same assets the CSS
       leaf uses, embedded here so the SVG stays self-contained inside any
       host). feTurbulence at these frequencies renders as featureless blur
       in Chromium — real bitmap grain is what makes the sheet read as
       cotton stock. -->
    <pattern id="es-book-paper-grain" width="128" height="128" patternUnits="userSpaceOnUse">
      <image href="data:image/png;base64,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" width="128" height="128" preserveAspectRatio="none" />
    </pattern>
    <pattern id="es-book-paper-fiber" width="256" height="128" patternUnits="userSpaceOnUse">
      <image href="data:image/png;base64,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" width="256" height="128" preserveAspectRatio="none" />
    </pattern>

    <!-- Fine woven bookcloth linen pattern (zero GPU filter cost) -->
    <pattern id="es-book-linen-weave" width="6" height="6" patternUnits="userSpaceOnUse">
      <path d="M0 1.5H6 M0 4.5H6" class="es-cloth-weft" />
      <path d="M1.5 0V6 M4.5 0V6" class="es-cloth-warp" />
    </pattern>

    <!-- Woven headband (堵头布) subtle alternating rib pattern -->
    <pattern id="es-book-headband-weave" width="4" height="4" patternUnits="userSpaceOnUse">
      <rect width="2" height="4" class="es-headband-a" />
      <rect x="2" width="2" height="4" class="es-headband-b" />
    </pattern>

    <!-- Hardcover cloth gradient -->
    <linearGradient id="es-book-cover-grad" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" class="es-stop-board-top" />
      <stop offset="48%" class="es-stop-board" />
      <stop offset="100%" class="es-stop-board-deep" />
    </linearGradient>

    <!-- Hardcover 3D bevel highlight & lower rim -->
    <linearGradient id="es-book-cover-bevel" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" class="es-stop-board-rim-light" />
      <stop offset="2.2%" class="es-stop-clear" />
      <stop offset="96.5%" class="es-stop-clear" />
      <stop offset="100%" class="es-stop-board-rim-dark" />
    </linearGradient>

    <!-- Cylindrical arch shading for left open page (center remains pure var(--book-paper)) -->
    <linearGradient id="es-book-left-shade" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" class="es-stop-edge-tint" />
      <stop offset="3.5%" class="es-stop-clear" />
      <stop offset="78%" class="es-stop-clear" />
      <stop offset="90%" class="es-stop-gutter-whisper" />
      <stop offset="96.5%" class="es-stop-gutter-soft" />
      <stop offset="99.2%" class="es-stop-gutter-deep" />
      <stop offset="100%" class="es-stop-gutter-crease" />
    </linearGradient>

    <!-- Cylindrical arch shading for right open page (matte velvety cotton-paper roll-off) -->
    <linearGradient id="es-book-right-shade" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" class="es-stop-gutter-crease" />
      <stop offset="1.2%" class="es-stop-gutter-deep" />
      <stop offset="3.6%" class="es-stop-gutter-soft" />
      <stop offset="8.5%" class="es-stop-gutter-whisper" />
      <stop offset="16%" class="es-stop-clear" />
      <stop offset="93%" class="es-stop-clear" />
      <stop offset="100%" class="es-stop-edge-tint" />
    </linearGradient>

    <!-- Soft warm bottom page-curl roll-off -->
    <linearGradient id="es-book-bottom-curl" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" class="es-stop-clear" />
      <stop offset="83%" class="es-stop-clear" />
      <stop offset="93.5%" class="es-stop-curl-soft" />
      <stop offset="100%" class="es-stop-curl-deep" />
    </linearGradient>

    <!-- Center sewn-spine valley overlay (soft matte crease + subtle whisper lift, zero chrome band) -->
    <linearGradient id="es-book-spine-fx" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" class="es-stop-clear" />
      <stop offset="36%" class="es-stop-gutter-whisper" />
      <stop offset="46.5%" class="es-stop-gutter-soft" />
      <stop offset="50%" class="es-stop-gutter-crease" />
      <stop offset="53%" class="es-stop-gutter-soft" />
      <stop offset="60%" class="es-stop-spine-lift" />
      <stop offset="78%" class="es-stop-clear" />
      <stop offset="100%" class="es-stop-clear" />
    </linearGradient>

    <!-- Tapered center crease line gradient (fades gently at top & bottom notches) -->
    <linearGradient id="es-book-crease-line-grad" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" class="es-stop-spine-line-fade" />
      <stop offset="4%" class="es-stop-spine-line" />
      <stop offset="96%" class="es-stop-spine-line" />
      <stop offset="100%" class="es-stop-spine-line-fade" />
    </linearGradient>

    <!-- Inactive die-cut tab surface & vertical top-lit sheen -->
    <linearGradient id="es-book-tab-inactive" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" class="es-stop-tab-root" />
      <stop offset="30%" class="es-stop-tab-body" />
      <stop offset="100%" class="es-stop-tab-tip" />
    </linearGradient>

    <linearGradient id="es-book-tab-children" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" class="es-stop-children-root" />
      <stop offset="30%" class="es-stop-children-body" />
      <stop offset="100%" class="es-stop-children-tip" />
    </linearGradient>

    <linearGradient id="es-book-tab-sheen" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" class="es-stop-tab-sheen-top" />
      <stop offset="28%" class="es-stop-clear" />
      <stop offset="76%" class="es-stop-clear" />
      <stop offset="100%" class="es-stop-tab-sheen-bot" />
    </linearGradient>

    <!-- Directional root occlusion shadow with left reserve so hover peek stays seamless -->
    <linearGradient id="es-book-tab-occlusion" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" class="es-stop-occlusion-strong" />
      <stop offset="28%" class="es-stop-occlusion-strong" />
      <stop offset="58%" class="es-stop-occlusion-soft" />
      <stop offset="100%" class="es-stop-clear" />
    </linearGradient>

    <!-- Weighted dual-stage desk ground shadow (contact + ambient penumbra) -->
    <filter id="es-book-ground-shadow" x="-6%" y="-6%" width="114%" height="120%" color-interpolation-filters="sRGB">
      <feDropShadow dx="0" dy="14" stdDeviation="15" class="es-shadow-ground-wide" />
      <feDropShadow dx="0" dy="3" stdDeviation="3.2" class="es-shadow-ground-tight" />
    </filter>

    <!-- Paper block contact shadow onto the hardcover cloth board -->
    <filter id="es-book-block-shadow" x="-5%" y="-5%" width="112%" height="114%" color-interpolation-filters="sRGB">
      <feDropShadow dx="0" dy="2.2" stdDeviation="2.2" class="es-shadow-block" />
    </filter>

    <!-- Open active right page + ear edge shadow onto lower sheets & tabs -->
    <filter id="es-book-active-page-shadow" x="-5%" y="-5%" width="114%" height="114%" color-interpolation-filters="sRGB">
      <feDropShadow dx="2.6" dy="2.2" stdDeviation="2.8" class="es-shadow-active-page" />
    </filter>

    <!-- Inactive die-cut tab cast shadow onto deeper tabs & sheets below it -->
    <filter id="es-book-inactive-tab-shadow" x="-18%" y="-20%" width="150%" height="156%" color-interpolation-filters="sRGB">
      <feDropShadow dx="1.8" dy="2.4" stdDeviation="2.1" class="es-shadow-inactive-tab" />
    </filter>
  </defs>`;
  document.body.appendChild(svg);
  return svg;
}

function offsetWithin(node, ancestor) {
  let left = 0;
  let top = 0;
  let cur = node;
  while (cur && cur !== ancestor) {
    left += cur.offsetLeft;
    top += cur.offsetTop;
    cur = cur.offsetParent;
  }
  return { left, top, width: node.offsetWidth, height: node.offsetHeight };
}

/**
 * Measure untransformed layout geometry of `.study-book-wrap`, pages, and tabs.
 * Using `offset*` instead of `getBoundingClientRect()` keeps geometry invariant
 * during 3D CSS page-turn transforms (`rotateY(90deg)`) and tab hover peeks.
 *
 * Narrow (compact) layout: below the 960px breakpoint the two HTML pages stack
 * into one continuous column — the handset itself becomes a single-page pocket
 * book whose spine hinge runs along the LEFT fore-edge. The same shell metric
 * shape is returned with `spineX` collapsed onto `leftX` and `compact: true`,
 * so the renderer can reuse every path builder while skipping the left leaf.
 */
export function measureShellMetrics(wrap) {
  const leftPage = wrap.querySelector(".study-page-left");
  const rightPage = wrap.querySelector(".study-page-right");
  if (!leftPage || !rightPage) return null;

  const wrapW = wrap.offsetWidth;
  const wrapH = wrap.offsetHeight;
  const leftBox = offsetWithin(leftPage, wrap);
  const rightBox = offsetWithin(rightPage, wrap);

  const handset = window.matchMedia?.("(max-width: 959px)")?.matches ?? false;
  const compact = handset || Math.abs(leftBox.top - rightBox.top) > 8;

  if (
    wrapW < 100 ||
    (!compact && (leftBox.width < 60 || rightBox.width < 60))
  ) {
    return null;
  }

  let leftX;
  let spineX;
  let rightX;
  let topY;
  let bottomY;
  if (compact) {
    // Single upright pocket-book page. Measure the book FRAME, not the page
    // content: the frame is stable from the moment the spread mounts, while
    // one of the HTML pages may still be empty (async excerpt loading), which
    // would otherwise collapse the metrics and leave the shell unrendered.
    const book = wrap.querySelector(".study-book");
    if (!book || book.offsetWidth < 60) return null;
    const bb = offsetWithin(book, wrap);
    const cs = getComputedStyle(book);
    const padL = parseFloat(cs.paddingLeft) || 0;
    const padR = parseFloat(cs.paddingRight) || 0;
    const padT = parseFloat(cs.paddingTop) || 0;
    const padB = parseFloat(cs.paddingBottom) || 0;
    // The hinge is the page surface's left fore-edge.
    leftX = bb.left + padL;
    spineX = leftX;
    rightX = bb.left + bb.width - padR;
    topY = bb.top + padT;
    bottomY = bb.top + bb.height - padB;
  } else {
    leftX = leftBox.left;
    spineX = (leftBox.left + leftBox.width + rightBox.left) / 2;
    rightX = rightBox.left + rightBox.width;
    topY = leftBox.top;
    bottomY = Math.max(leftBox.top + leftBox.height, rightBox.top + rightBox.height);
  }

  // On handset widths the fore-edge thumb-index rail is replaced by a bottom
  // tab bar (see the max-width: 959px rules in study-book.css), so the shell
  // pages render as plain rectangles without die-cut ears.
  const tabs = handset ? [] : [...wrap.querySelectorAll(".study-tabs .study-tab")].map((btn) => {
    const box = offsetWithin(btn, wrap);
    return {
      id: btn.dataset.studyTab || "",
      y: box.top,
      h: box.height,
      protrude: Math.max(38, box.left + box.width - rightX),
      active: btn.classList.contains("is-active"),
      disabled: btn.classList.contains("is-disabled"),
      isChildren: btn.classList.contains("study-tab-children"),
    };
  });

  return {
    width: wrapW,
    height: wrapH,
    leftX,
    topY,
    spineX,
    rightX,
    bottomY,
    tabs,
    compact,
  };
}

function setLayerBox(svg, m) {
  svg.setAttribute("viewBox", `0 0 ${n(m.width)} ${n(m.height)}`);
}

function deckShadeClass(layer) {
  const bucket = Math.min(6, Math.max(1, Math.ceil((layer / DECK_LAYERS) * 6)));
  const sig = SIGNATURE_LEAVES.has(layer) ? " is-signature" : "";
  return `es-book-deck es-book-deck-${bucket}${sig}`;
}

/**
 * Render all three SVG layers from live DOM measurements.
 */
export function renderBookShellSvgs({ decksSvg, inactiveSvg, activePageSvg }, m, activeTabId) {
  setLayerBox(decksSvg, m);
  setLayerBox(inactiveSvg, m);
  setLayerBox(activePageSvg, m);

  const progress = TAB_PROGRESS[activeTabId] ?? 0.48;
  const leftScale = 0.68 + progress * 0.36;
  const rightScale = 1.06 - progress * 0.36;
  // On the handset ("掌上之书"), frame the open double-page hardcover like a
  // camera focused on the right page: the real left page extends naturally off
  // the left edge of the viewport (gm.leftX = spineX - rightPageW), so the
  // viewport shows the sewn spine, symmetric headbands, and the natural sliver
  // of the open left page rather than a chopped or squashed miniature cover.
  const rightPageW = m.rightX - m.spineX;
  const gm = m.compact ? { ...m, leftX: m.spineX - rightPageW } : m;
  const leftDeckScale = m.compact ? leftScale * 0.72 : leftScale;
  const rightDeckScale = m.compact ? rightScale * 0.72 : rightScale;
  const fanScaleY = m.compact ? 0.66 : 1;
  const coverInset = m.compact ? 3.8 : 4.8;

  const maxLeftDeck = DECK_MAX_X * leftDeckScale;
  const maxRightDeck = DECK_MAX_X * rightDeckScale;

  // =========================================================================
  // Layer 1 (z:0): Hardcover cloth board, headbands, left page block & left open page
  // =========================================================================
  decksSvg.innerHTML = "";

  const coverLeft = m.compact
    ? gm.leftX - maxLeftDeck - coverInset
    : Math.max(0, gm.leftX - maxLeftDeck - coverInset);
  const coverRight = gm.rightX + maxRightDeck + coverInset;
  const coverTop = Math.max(2, gm.topY - 3);
  const coverBottom = gm.bottomY + DECK_MAX_Y * fanScaleY + 5.4;
  const coverW = coverRight - coverLeft;
  const coverH = coverBottom - coverTop;

  const coverRx = m.compact ? "13.5" : "15.5";
  const coverBevelRx = m.compact ? "13" : "15";

  // Hardcover cloth base + ground shadow
  decksSvg.appendChild(
    el("rect", {
      class: "es-book-cover",
      x: n(coverLeft),
      y: n(coverTop),
      width: n(coverW),
      height: n(coverH),
      rx: coverRx,
      ry: coverRx,
      fill: "url(#es-book-cover-grad)",
      filter: "url(#es-book-ground-shadow)",
    }),
  );

  // Subtle woven linen cloth texture + 3D top/bottom bevel on hardcover board
  decksSvg.appendChild(
    el("rect", {
      x: n(coverLeft),
      y: n(coverTop),
      width: n(coverW),
      height: n(coverH),
      rx: coverRx,
      ry: coverRx,
      fill: "url(#es-book-linen-weave)",
    }),
  );
  decksSvg.appendChild(
    el("rect", {
      x: n(coverLeft + 0.5),
      y: n(coverTop + 0.5),
      width: n(coverW - 1),
      height: n(coverH - 1),
      rx: coverBevelRx,
      ry: coverBevelRx,
      fill: "url(#es-book-cover-bevel)",
    }),
  );

  // Full symmetric bottom curved cloth spine foot + woven headbands (堵头布)
  const footSpan = m.compact
    ? Math.min(26, rightPageW * 0.08)
    : Math.min(38, (gm.rightX - gm.leftX) * 0.036);
  const footDip = m.compact ? 5.6 : 7.5;
  const spineFootD = `M ${n(gm.spineX - footSpan)} ${n(coverBottom - 0.5)} Q ${n(gm.spineX)} ${n(coverBottom + footDip)} ${n(gm.spineX + footSpan)} ${n(coverBottom - 0.5)}`;
  decksSvg.appendChild(el("path", { class: "es-book-spine-foot", d: spineFootD }));
  decksSvg.appendChild(el("path", { d: spineFootD, fill: "url(#es-book-linen-weave)" }));

  // Recessed hollow spine tube & top/bottom woven headbands peeking inside the spine V-notches
  const hbSpan = Math.min(20, footSpan * (m.compact ? 0.58 : 0.55));
  decksSvg.appendChild(
    el("path", {
      class: "es-book-spine-hollow",
      d: `M ${n(gm.spineX - hbSpan)} ${n(coverBottom - 1)} Q ${n(gm.spineX)} ${n(coverBottom + (m.compact ? 2.6 : 3.2))} ${n(gm.spineX + hbSpan)} ${n(coverBottom - 1)} Z`,
    }),
  );
  decksSvg.appendChild(
    el("path", {
      class: "es-book-headband",
      d: `M ${n(gm.spineX - hbSpan * 0.85)} ${n(gm.bottomY + DECK_MAX_Y * fanScaleY + 2.2)} Q ${n(gm.spineX)} ${n(gm.bottomY + DECK_MAX_Y * fanScaleY + (m.compact ? 4.4 : 5.6))} ${n(gm.spineX + hbSpan * 0.85)} ${n(gm.bottomY + DECK_MAX_Y * fanScaleY + 2.2)}`,
      fill: "none",
      stroke: "url(#es-book-headband-weave)",
      "stroke-width": "2.4",
      "stroke-linecap": "round",
    }),
  );
  decksSvg.appendChild(
    el("path", {
      class: "es-book-headband",
      d: `M ${n(gm.spineX - hbSpan * 0.72)} ${n(gm.topY + 4.4)} Q ${n(gm.spineX)} ${n(gm.topY + 1.4)} ${n(gm.spineX + hbSpan * 0.72)} ${n(gm.topY + 4.4)}`,
      fill: "none",
      stroke: "url(#es-book-headband-weave)",
      "stroke-width": "2.1",
      "stroke-linecap": "round",
    }),
  );

  // Left 10-leaf signature-grouped page block (extends naturally off-camera on compact)
  const maxAllowedLeft = Math.max(4, gm.leftX - coverLeft - 2.6);
  for (let i = DECK_LAYERS; i >= 1; i--) {
    const { ox, oy } = deckOffset(i, leftDeckScale, fanScaleY);
    decksSvg.appendChild(
      el("path", {
        class: deckShadeClass(i),
        d: buildLeftPagePath(gm, Math.min(ox, maxAllowedLeft), oy),
        filter: i === DECK_LAYERS ? "url(#es-book-block-shadow)" : null,
        "data-deck": `left-L${i}`,
      }),
    );
  }

  // Open left page: exact var(--book-paper) + cylindrical arch lighting + bottom curl + sunlit bevel
  // Rendered on compact too so the left sliver of the viewport shows real open
  // left-page paper rising out of the spine and extending naturally off-screen.
  const leftPath = buildLeftPagePath(gm, 0, 0);
  const leftClipId = "es-clip-left-page";
  const leftClip = el("clipPath", { id: leftClipId });
  leftClip.appendChild(el("path", { d: leftPath }));
  decksSvg.appendChild(leftClip);

  decksSvg.appendChild(el("path", { class: "es-book-page-base", d: leftPath }));
  decksSvg.appendChild(el("path", { d: leftPath, fill: "url(#es-book-left-shade)" }));
  if (m.compact) {
    decksSvg.appendChild(
      el("path", { d: leftPath, fill: "url(#es-book-paper-grain)", "clip-path": `url(#${leftClipId})` }),
    );
    decksSvg.appendChild(
      el("path", { d: leftPath, fill: "url(#es-book-paper-fiber)", "clip-path": `url(#${leftClipId})` }),
    );
  }
  decksSvg.appendChild(el("path", { d: leftPath, fill: "url(#es-book-bottom-curl)" }));
  decksSvg.appendChild(
    el("path", {
      class: "es-book-inner-highlight",
      d: leftPath,
      fill: "none",
      transform: "translate(0.6, 0.8)",
      "clip-path": `url(#${leftClipId})`,
    }),
  );

  // =========================================================================
  // Layer 2 (z:1): Right 10-leaf page block INTERLEAVED with inactive tabs by physical depth
  // =========================================================================
  inactiveSvg.innerHTML = "";

  const activeIdx = m.tabs.findIndex((t) => t.active);
  const tabsByLeaf = new Map();
  m.tabs.forEach((tab, idx) => {
    if (tab.active) return;
    const depth = activeIdx >= 0 ? Math.abs(idx - activeIdx) : idx + 1;
    // Anchor each depth cleanly to a physical right-deck sheet:
    // depth 1 -> L1, depth 2 -> L3, depth 3 -> L5, depth 4 -> L7, depth 5 -> L9, depth 6 -> L10
    const ownerLeaf = Math.min(DECK_LAYERS, Math.max(1, depth * 2 - 1));
    if (!tabsByLeaf.has(ownerLeaf)) tabsByLeaf.set(ownerLeaf, []);
    tabsByLeaf.get(ownerLeaf).push({ tab, depth });
  });

  // Paint from deepest sheet (L10) up to shallowest sheet (L1).
  // Any sheet above a tab paints AFTER that tab, naturally stepping over its left root
  // and keeping shallower tabs physically above deeper tabs even while hovering.
  for (let i = DECK_LAYERS; i >= 1; i--) {
    const { ox, oy } = deckOffset(i, rightDeckScale, fanScaleY);
    inactiveSvg.appendChild(
      el("path", {
        class: deckShadeClass(i),
        d: buildRightDeckPath(m, ox, oy),
        filter: i === DECK_LAYERS ? "url(#es-book-block-shadow)" : null,
        "data-deck": `right-L${i}`,
      }),
    );

    const anchored = tabsByLeaf.get(i);
    if (!anchored) continue;

    // Overhanging edge is the immediately higher leaf (L_(i-1)), or L0 (m.rightX) when i === 1.
    // Tuck the tab shoulder root behind the overhanging edge so a +4px hover peek never exposes a seam.
    const upperOx = i > 1 ? deckOffset(i - 1, rightDeckScale).ox : 0;
    const rootX = m.rightX + upperOx - 1.5;

    for (const { tab, depth } of anchored) {
      const g = el("g", {
        class: "es-inactive-tab-group",
        "data-shell-tab": tab.id,
        "data-tab-depth": depth,
      });

      const d = buildInactiveTabPath(m, tab, rootX);
      const fillUrl = tab.isChildren ? "url(#es-book-tab-children)" : "url(#es-book-tab-inactive)";

      g.appendChild(
        el("path", {
          class: `es-inactive-tab-shape${tab.disabled ? " is-disabled" : ""}`,
          d,
          fill: fillUrl,
          filter: "url(#es-book-inactive-tab-shadow)",
        }),
      );

      const clipId = `es-clip-tab-${tab.id}`;
      const clip = el("clipPath", { id: clipId });
      clip.appendChild(el("path", { d }));
      g.appendChild(clip);

      // Subtle vertical sheen (top sunlit, bottom gently shaded)
      g.appendChild(
        el("path", {
          d,
          fill: "url(#es-book-tab-sheen)",
        }),
      );

      // Progressive physical depth veil so deeper tabs read naturally recessed
      if (depth > 1) {
        g.appendChild(
          el("path", {
            class: "es-tab-depth-veil",
            d,
            opacity: n(Math.min(0.18, (depth - 1) * 0.036)),
          }),
        );
      }

      // Root occlusion shadow with 6px left reserve so sliding out on hover stays hugged to L_(i-1)
      g.appendChild(
        el("rect", {
          x: n(m.rightX + upperOx - 6),
          y: n(tab.y - 18),
          width: n(21 + Math.min(4, depth * 0.7)),
          height: n(tab.h + 36),
          fill: "url(#es-book-tab-occlusion)",
          "clip-path": `url(#${clipId})`,
        }),
      );

      inactiveSvg.appendChild(g);
    }
  }

  // =========================================================================
  // Layer 3 (z:2): Unified open right page + active die-cut ear (0px seam) & sewn spine crease
  // =========================================================================
  activePageSvg.innerHTML = "";

  const activeTab = m.tabs.find((t) => t.active) || null;
  const unifiedPath = buildUnifiedRightPagePath(m, activeTab);

  const spreadClipId = "es-clip-spread";
  const spreadClip = el("clipPath", { id: spreadClipId });
  spreadClip.appendChild(el("path", { d: leftPath }));
  spreadClip.appendChild(el("path", { d: unifiedPath }));
  activePageSvg.appendChild(spreadClip);

  activePageSvg.appendChild(
    el("path", {
      class: "es-book-page-base es-book-right-unified",
      d: unifiedPath,
      filter: "url(#es-book-active-page-shadow)",
      "data-unified-tab": activeTab ? activeTab.id : "none",
    }),
  );
  activePageSvg.appendChild(el("path", { d: unifiedPath, fill: "url(#es-book-right-shade)" }));
  // Cotton grain + fiber woven into the sheet itself (compact only: the desk
  // spread keeps its clean large-page look).
  if (m.compact) {
    activePageSvg.appendChild(
      el("path", { d: unifiedPath, fill: "url(#es-book-paper-grain)", "clip-path": `url(#${spreadClipId})` }),
    );
    activePageSvg.appendChild(
      el("path", { d: unifiedPath, fill: "url(#es-book-paper-fiber)", "clip-path": `url(#${spreadClipId})` }),
    );
  }
  activePageSvg.appendChild(el("path", { d: unifiedPath, fill: "url(#es-book-bottom-curl)" }));
  activePageSvg.appendChild(
    el("path", {
      class: "es-book-inner-highlight",
      d: unifiedPath,
      fill: "none",
      transform: "translate(-0.6, 0.8)",
      "clip-path": `url(#${spreadClipId})`,
    }),
  );

  // Sewn-spine cylinder valley and tapered binding crease, centered on m.spineX
  // so it shades both the open right page and the visible sliver of the open
  // left page identically to the desktop double-page spread.
  const spineW = m.compact
    ? Math.min(52, rightPageW * 0.15)
    : Math.min(82, (m.rightX - m.leftX) * 0.068);
  activePageSvg.appendChild(
    el("rect", {
      x: n(m.spineX - spineW / 2),
      y: n(m.topY - 2),
      width: n(spineW),
      height: n(m.bottomY - m.topY + 8),
      fill: "url(#es-book-spine-fx)",
      "clip-path": `url(#${spreadClipId})`,
    }),
  );
  activePageSvg.appendChild(
    el("line", {
      class: "es-book-spine-line",
      x1: n(m.spineX),
      y1: n(m.topY + 6.5),
      x2: n(m.spineX),
      y2: n(m.bottomY + 4),
    }),
  );
}
