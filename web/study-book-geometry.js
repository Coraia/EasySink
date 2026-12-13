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

function deckOffset(layer, scaleX = 1) {
  const t = layer / DECK_LAYERS;
  // Slightly tighter spacing near the open top sheet, fanning subtly toward the cover board.
  const easedX = Math.pow(t, 1.06);
  const easedY = Math.pow(t, 1.04);
  return {
    ox: easedX * DECK_MAX_X * scaleX,
    oy: easedY * DECK_MAX_Y,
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
  const span = spineCurveSpan(m.spineX - lx);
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
 */
export function measureShellMetrics(wrap) {
  const leftPage = wrap.querySelector(".study-page-left");
  const rightPage = wrap.querySelector(".study-page-right");
  if (!leftPage || !rightPage) return null;

  const wrapW = wrap.offsetWidth;
  const wrapH = wrap.offsetHeight;
  const leftBox = offsetWithin(leftPage, wrap);
  const rightBox = offsetWithin(rightPage, wrap);

  if (
    wrapW < 100 ||
    leftBox.width < 60 ||
    rightBox.width < 60 ||
    Math.abs(leftBox.top - rightBox.top) > 8
  ) {
    return null;
  }

  const leftX = leftBox.left;
  const topY = leftBox.top;
  const spineX = (leftBox.left + leftBox.width + rightBox.left) / 2;
  const rightX = rightBox.left + rightBox.width;
  const bottomY = Math.max(leftBox.top + leftBox.height, rightBox.top + rightBox.height);

  const tabs = [...wrap.querySelectorAll(".study-tabs .study-tab")].map((btn) => {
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

  const maxLeftDeck = DECK_MAX_X * leftScale;
  const maxRightDeck = DECK_MAX_X * rightScale;

  // =========================================================================
  // Layer 1 (z:0): Hardcover cloth board, headbands, left page block & left open page
  // =========================================================================
  decksSvg.innerHTML = "";

  const coverLeft = Math.max(0, m.leftX - maxLeftDeck - 4.8);
  const coverRight = m.rightX + maxRightDeck + 4.8;
  const coverTop = Math.max(0, m.topY - 3);
  const coverBottom = m.bottomY + DECK_MAX_Y + 5.4;
  const coverW = coverRight - coverLeft;
  const coverH = coverBottom - coverTop;

  // Hardcover cloth base + ground shadow
  decksSvg.appendChild(
    el("rect", {
      class: "es-book-cover",
      x: n(coverLeft),
      y: n(coverTop),
      width: n(coverW),
      height: n(coverH),
      rx: "15.5",
      ry: "15.5",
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
      rx: "15.5",
      ry: "15.5",
      fill: "url(#es-book-linen-weave)",
    }),
  );
  decksSvg.appendChild(
    el("rect", {
      x: n(coverLeft + 0.5),
      y: n(coverTop + 0.5),
      width: n(coverW - 1),
      height: n(coverH - 1),
      rx: "15",
      ry: "15",
      fill: "url(#es-book-cover-bevel)",
    }),
  );

  // Bottom curved cloth spine foot + woven headband (堵头布)
  const footSpan = Math.min(38, (m.rightX - m.leftX) * 0.036);
  const spineFootD = `M ${n(m.spineX - footSpan)} ${n(coverBottom - 0.5)} Q ${n(m.spineX)} ${n(coverBottom + 7.5)} ${n(m.spineX + footSpan)} ${n(coverBottom - 0.5)}`;
  decksSvg.appendChild(el("path", { class: "es-book-spine-foot", d: spineFootD }));
  decksSvg.appendChild(el("path", { d: spineFootD, fill: "url(#es-book-linen-weave)" }));

  // Recessed hollow spine tube & top/bottom woven headbands peeking inside the spine V-notches
  const hbSpan = Math.min(20, footSpan * 0.55);
  decksSvg.appendChild(
    el("path", {
      class: "es-book-spine-hollow",
      d: `M ${n(m.spineX - hbSpan)} ${n(coverBottom - 1)} Q ${n(m.spineX)} ${n(coverBottom + 3.2)} ${n(m.spineX + hbSpan)} ${n(coverBottom - 1)} Z`,
    }),
  );
  decksSvg.appendChild(
    el("path", {
      class: "es-book-headband",
      d: `M ${n(m.spineX - hbSpan * 0.85)} ${n(m.bottomY + DECK_MAX_Y + 2.2)} Q ${n(m.spineX)} ${n(m.bottomY + DECK_MAX_Y + 5.6)} ${n(m.spineX + hbSpan * 0.85)} ${n(m.bottomY + DECK_MAX_Y + 2.2)}`,
      fill: "none",
      stroke: "url(#es-book-headband-weave)",
      "stroke-width": "2.4",
      "stroke-linecap": "round",
    }),
  );
  decksSvg.appendChild(
    el("path", {
      class: "es-book-headband",
      d: `M ${n(m.spineX - hbSpan * 0.72)} ${n(m.topY + 4.4)} Q ${n(m.spineX)} ${n(m.topY + 1.4)} ${n(m.spineX + hbSpan * 0.72)} ${n(m.topY + 4.4)}`,
      fill: "none",
      stroke: "url(#es-book-headband-weave)",
      "stroke-width": "2.1",
      "stroke-linecap": "round",
    }),
  );

  // Left 10-leaf signature-grouped page block
  const maxAllowedLeft = Math.max(4, m.leftX - coverLeft - 2.6);
  for (let i = DECK_LAYERS; i >= 1; i--) {
    const { ox, oy } = deckOffset(i, leftScale);
    decksSvg.appendChild(
      el("path", {
        class: deckShadeClass(i),
        d: buildLeftPagePath(m, Math.min(ox, maxAllowedLeft), oy),
        filter: i === DECK_LAYERS ? "url(#es-book-block-shadow)" : null,
        "data-deck": `left-L${i}`,
      }),
    );
  }

  // Open left page: exact var(--book-paper) + cylindrical arch lighting + bottom curl + sunlit bevel
  const leftPath = buildLeftPagePath(m, 0, 0);
  const leftClipId = "es-clip-left-page";
  const leftClip = el("clipPath", { id: leftClipId });
  leftClip.appendChild(el("path", { d: leftPath }));
  decksSvg.appendChild(leftClip);

  decksSvg.appendChild(el("path", { class: "es-book-page-base", d: leftPath }));
  decksSvg.appendChild(el("path", { d: leftPath, fill: "url(#es-book-left-shade)" }));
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
    const { ox, oy } = deckOffset(i, rightScale);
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
    const upperOx = i > 1 ? deckOffset(i - 1, rightScale).ox : 0;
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

  // Center sewn-spine cylinder valley and tapered binding crease
  const spineW = Math.min(82, (m.rightX - m.leftX) * 0.068);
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
