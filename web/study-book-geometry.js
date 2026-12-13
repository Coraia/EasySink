/**
 * Responsive SVG geometry engine for EasySink's Book-within-a-Book ("书中之书") shell.
 *
 * Renders three layered SVGs aligned to the live `.study-book-wrap` metrics:
 *   1. Hardcover board, ground shadow, bottom spine foot, fanned page decks, and left open page.
 *   2. Inactive right fore-edge die-cut tabs tucked beneath the open right page with root occlusion.
 *   3. Unified right open page + active die-cut ear as one closed Bezier path (0px seam) plus
 *      center spine shading and subtle bottom page-curl gradient.
 *
 * All colors bind to CSS custom properties (`--book-*`, `--tab-*`) so paper / sepia / night
 * themes stay in sync with zero color delta against the reading page (`var(--paper)`).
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

const DECK_LAYERS = 6;
const DECK_STEP_X = 1.85;
const DECK_STEP_Y = 1.7;
const TAB_TUCK_IN = 14;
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
  return Math.min(132, Math.max(44, pageWidth * 0.24));
}

/**
 * Closed SVG path for the left page (or a left deck layer shifted outward/downward).
 */
export function buildLeftPagePath(m, offsetX = 0, offsetY = 0) {
  const lx = m.leftX - offsetX;
  const ty = m.topY + offsetY * 0.42;
  const by = m.bottomY + offsetY;
  const r = Math.min(CORNER_R, Math.max(6, (by - ty) * 0.08));
  const span = spineCurveSpan(m.spineX - lx);
  const spineTop = m.topY + 5 + offsetY * 0.35;
  const spineBottom = m.bottomY + 3 + offsetY * 0.68;

  return [
    `M ${n(m.spineX)} ${n(spineTop)}`,
    `C ${n(m.spineX - span * 0.18)} ${n(ty)}, ${n(m.spineX - span * 0.54)} ${n(ty)}, ${n(m.spineX - span)} ${n(ty)}`,
    `L ${n(lx + r)} ${n(ty)}`,
    `Q ${n(lx)} ${n(ty)} ${n(lx)} ${n(ty + r)}`,
    `L ${n(lx)} ${n(by - r)}`,
    `Q ${n(lx)} ${n(by)} ${n(lx + r)} ${n(by)}`,
    `L ${n(m.spineX - span)} ${n(by)}`,
    `C ${n(m.spineX - span * 0.5)} ${n(by)}, ${n(m.spineX - span * 0.18)} ${n(by - 2)}, ${n(m.spineX)} ${n(spineBottom)}`,
    "Z",
  ].join(" ");
}

/**
 * Closed SVG path for the right page without a tab (used for decks and settings spread).
 */
export function buildRightDeckPath(m, offsetX = 0, offsetY = 0) {
  const rx = m.rightX + offsetX;
  const ty = m.topY + offsetY * 0.48;
  const by = m.bottomY + offsetY;
  const r = Math.min(CORNER_R, Math.max(6, (by - ty) * 0.08));
  const span = spineCurveSpan(rx - m.spineX);
  const spineTop = m.topY + 5 + offsetY * 0.35;
  const spineBottom = m.bottomY + 3 + offsetY * 0.68;

  return [
    `M ${n(m.spineX)} ${n(spineTop)}`,
    `C ${n(m.spineX + span * 0.18)} ${n(ty)}, ${n(m.spineX + span * 0.54)} ${n(ty)}, ${n(m.spineX + span)} ${n(ty)}`,
    `L ${n(rx - r)} ${n(ty)}`,
    `Q ${n(rx)} ${n(ty)} ${n(rx)} ${n(ty + r)}`,
    `L ${n(rx)} ${n(by - r)}`,
    `Q ${n(rx)} ${n(by)} ${n(rx - r)} ${n(by)}`,
    `L ${n(m.spineX + span)} ${n(by)}`,
    `C ${n(m.spineX + span * 0.5)} ${n(by)}, ${n(m.spineX + span * 0.18)} ${n(by - 2)}, ${n(m.spineX)} ${n(spineBottom)}`,
    "Z",
  ].join(" ");
}

function tabCurveParams(m, tab, extraProtrude = 0) {
  const rx = m.rightX;
  const tx = rx + tab.protrude + extraProtrude;
  const y1 = tab.y;
  const y2 = tab.y + tab.h;
  const rawS = Math.min(13, Math.max(9, tab.h * 0.17));
  const topClear = Math.max(0, y1 - (m.topY + CORNER_R + 2));
  const bottomClear = Math.max(0, m.bottomY - CORNER_R - 2 - y2);
  const sTop = Math.min(rawS, topClear);
  const sBot = Math.min(rawS, bottomClear);
  const taper = Math.min(4.5, tab.h * 0.065);
  const tr = Math.min(14, Math.max(9, (tab.h - taper * 2) * 0.24));
  const shoulderX = Math.min(13, tab.protrude * 0.24);
  return { rx, tx, y1, y2, sTop, sBot, taper, tr, shoulderX };
}

/**
 * Single closed Bezier path uniting the open right page with its active die-cut tab (0px seam).
 */
export function buildUnifiedRightPagePath(m, activeTab) {
  if (!activeTab) return buildRightDeckPath(m, 0, 0);

  const { rx, tx, y1, y2, sTop, sBot, taper, tr, shoulderX } = tabCurveParams(m, activeTab, 2);
  const ty = m.topY;
  const by = m.bottomY;
  const r = Math.min(CORNER_R, Math.max(6, (by - ty) * 0.08));
  const span = spineCurveSpan(rx - m.spineX);
  const spineTop = ty + 5;
  const spineBottom = by + 3;

  return [
    `M ${n(m.spineX)} ${n(spineTop)}`,
    `C ${n(m.spineX + span * 0.18)} ${n(ty)}, ${n(m.spineX + span * 0.54)} ${n(ty)}, ${n(m.spineX + span)} ${n(ty)}`,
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
    `C ${n(m.spineX + span * 0.5)} ${n(by)}, ${n(m.spineX + span * 0.18)} ${n(by - 2)}, ${n(m.spineX)} ${n(spineBottom)}`,
    "Z",
  ].join(" ");
}

/**
 * Closed SVG path for an inactive die-cut tab tucked under the right open page.
 */
export function buildInactiveTabPath(m, tab) {
  const { rx, tx, y1, y2, sTop, sBot, taper, tr, shoulderX } = tabCurveParams(m, tab, 0);
  const tuckX = rx - TAB_TUCK_IN;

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
    <linearGradient id="es-book-cover-grad" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" class="es-stop-board" />
      <stop offset="100%" class="es-stop-board-deep" />
    </linearGradient>

    <linearGradient id="es-book-left-shade" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" class="es-stop-edge-tint" />
      <stop offset="5%" class="es-stop-clear" />
      <stop offset="86%" class="es-stop-clear" />
      <stop offset="96%" class="es-stop-gutter-soft" />
      <stop offset="100%" class="es-stop-gutter-deep" />
    </linearGradient>

    <linearGradient id="es-book-right-shade" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" class="es-stop-gutter-deep" />
      <stop offset="4%" class="es-stop-gutter-soft" />
      <stop offset="13%" class="es-stop-clear" />
      <stop offset="91%" class="es-stop-clear" />
      <stop offset="100%" class="es-stop-edge-tint" />
    </linearGradient>

    <linearGradient id="es-book-bottom-curl" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" class="es-stop-clear" />
      <stop offset="82%" class="es-stop-clear" />
      <stop offset="93%" class="es-stop-curl-soft" />
      <stop offset="100%" class="es-stop-curl-deep" />
    </linearGradient>

    <linearGradient id="es-book-spine-fx" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" class="es-stop-clear" />
      <stop offset="43%" class="es-stop-gutter-soft" />
      <stop offset="50%" class="es-stop-gutter-crease" />
      <stop offset="56%" class="es-stop-spine-lift" />
      <stop offset="72%" class="es-stop-gutter-whisper" />
      <stop offset="100%" class="es-stop-clear" />
    </linearGradient>

    <linearGradient id="es-book-tab-inactive" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" class="es-stop-tab-root" />
      <stop offset="32%" class="es-stop-tab-body" />
      <stop offset="100%" class="es-stop-tab-tip" />
    </linearGradient>

    <linearGradient id="es-book-tab-children" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" class="es-stop-children-root" />
      <stop offset="32%" class="es-stop-children-body" />
      <stop offset="100%" class="es-stop-children-tip" />
    </linearGradient>

    <linearGradient id="es-book-tab-occlusion" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" class="es-stop-occlusion-strong" />
      <stop offset="48%" class="es-stop-occlusion-soft" />
      <stop offset="100%" class="es-stop-clear" />
    </linearGradient>

    <filter id="es-book-ground-shadow" x="-6%" y="-6%" width="114%" height="118%" color-interpolation-filters="sRGB">
      <feDropShadow dx="0" dy="10" stdDeviation="10" class="es-shadow-ground-wide" />
      <feDropShadow dx="0" dy="2.5" stdDeviation="3" class="es-shadow-ground-tight" />
    </filter>

    <filter id="es-book-active-page-shadow" x="-5%" y="-5%" width="114%" height="114%" color-interpolation-filters="sRGB">
      <feDropShadow dx="2.5" dy="2" stdDeviation="2.6" class="es-shadow-active-page" />
    </filter>

    <filter id="es-book-inactive-tab-shadow" x="-18%" y="-18%" width="150%" height="150%" color-interpolation-filters="sRGB">
      <feDropShadow dx="1.5" dy="1.8" stdDeviation="1.8" class="es-shadow-inactive-tab" />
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
 * Returns null when the spread is collapsed to single-column (< 960px) or not laid out.
 */
export function measureShellMetrics(wrap) {
  const leftPage = wrap.querySelector(".study-page-left");
  const rightPage = wrap.querySelector(".study-page-right");
  if (!leftPage || !rightPage) return null;

  const wrapW = wrap.offsetWidth;
  const wrapH = wrap.offsetHeight;
  const leftBox = offsetWithin(leftPage, wrap);
  const rightBox = offsetWithin(rightPage, wrap);

  // Single-column mobile/narrow layout stacks pages vertically.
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

/**
 * Render all three SVG layers from live DOM measurements.
 */
export function renderBookShellSvgs({ decksSvg, inactiveSvg, activePageSvg }, m, activeTabId) {
  setLayerBox(decksSvg, m);
  setLayerBox(inactiveSvg, m);
  setLayerBox(activePageSvg, m);

  const progress = TAB_PROGRESS[activeTabId] ?? 0.48;
  const leftScale = 0.65 + progress * 0.42;
  const rightScale = 1.08 - progress * 0.38;

  const maxLeftDeck = DECK_LAYERS * DECK_STEP_X * leftScale;
  const maxRightDeck = DECK_LAYERS * DECK_STEP_X * rightScale;
  const maxBottomDeck = DECK_LAYERS * DECK_STEP_Y;

  // --- Layer 1: Hardcover board, spine foot, left/right fanned decks, left open page ---
  decksSvg.innerHTML = "";

  const coverLeft = Math.max(0, m.leftX - maxLeftDeck - 4.5);
  const coverRight = m.rightX + maxRightDeck + 4.5;
  const coverTop = Math.max(0, m.topY - 2);
  const coverBottom = m.bottomY + maxBottomDeck + 5;

  decksSvg.appendChild(
    el("rect", {
      class: "es-book-cover",
      x: n(coverLeft),
      y: n(coverTop),
      width: n(coverRight - coverLeft),
      height: n(coverBottom - coverTop),
      rx: "15",
      ry: "15",
      fill: "url(#es-book-cover-grad)",
      filter: "url(#es-book-ground-shadow)",
    }),
  );

  // Subtle curved spine foot beneath the center crease
  const footSpan = Math.min(34, (m.rightX - m.leftX) * 0.032);
  decksSvg.appendChild(
    el("path", {
      class: "es-book-spine-foot",
      d: `M ${n(m.spineX - footSpan)} ${n(coverBottom - 0.5)} Q ${n(m.spineX)} ${n(coverBottom + 6.5)} ${n(m.spineX + footSpan)} ${n(coverBottom - 0.5)}`,
    }),
  );

  // Right fanned deck sheets (bottom-most to top-most)
  for (let i = DECK_LAYERS; i >= 1; i--) {
    const ox = i * DECK_STEP_X * rightScale;
    const oy = i * DECK_STEP_Y;
    decksSvg.appendChild(
      el("path", {
        class: `es-book-deck es-book-deck-${i}`,
        d: buildRightDeckPath(m, ox, oy),
        "data-deck": `right-L${i}`,
      }),
    );
  }

  // Left fanned deck sheets
  for (let i = DECK_LAYERS; i >= 1; i--) {
    const ox = Math.min(i * DECK_STEP_X * leftScale, Math.max(4, m.leftX - coverLeft - 2.5));
    const oy = i * DECK_STEP_Y;
    decksSvg.appendChild(
      el("path", {
        class: `es-book-deck es-book-deck-${i}`,
        d: buildLeftPagePath(m, ox, oy),
        "data-deck": `left-L${i}`,
      }),
    );
  }

  // Left open page: exact var(--book-paper) base + horizontal spine shading + bottom curl
  const leftPath = buildLeftPagePath(m, 0, 0);
  decksSvg.appendChild(
    el("path", {
      class: "es-book-page-base",
      d: leftPath,
    }),
  );
  decksSvg.appendChild(
    el("path", {
      d: leftPath,
      fill: "url(#es-book-left-shade)",
    }),
  );
  decksSvg.appendChild(
    el("path", {
      d: leftPath,
      fill: "url(#es-book-bottom-curl)",
    }),
  );

  // --- Layer 2: Inactive die-cut tabs tucked beneath right page ---
  inactiveSvg.innerHTML = "";

  for (const tab of m.tabs) {
    if (tab.active) continue;

    const g = el("g", {
      class: "es-inactive-tab-group",
      "data-shell-tab": tab.id,
    });
    const d = buildInactiveTabPath(m, tab);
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

    g.appendChild(
      el("rect", {
        x: n(m.rightX - 1),
        y: n(tab.y - 16),
        width: "16",
        height: n(tab.h + 32),
        fill: "url(#es-book-tab-occlusion)",
        "clip-path": `url(#${clipId})`,
      }),
    );

    inactiveSvg.appendChild(g);
  }

  // --- Layer 3: Unified open right page + active die-cut ear (single closed path) + spine crease ---
  activePageSvg.innerHTML = "";

  const activeTab = m.tabs.find((t) => t.active) || null;
  const unifiedPath = buildUnifiedRightPagePath(m, activeTab);

  activePageSvg.appendChild(
    el("path", {
      class: "es-book-page-base es-book-right-unified",
      d: unifiedPath,
      filter: "url(#es-book-active-page-shadow)",
      "data-unified-tab": activeTab ? activeTab.id : "none",
    }),
  );
  activePageSvg.appendChild(
    el("path", {
      d: unifiedPath,
      fill: "url(#es-book-right-shade)",
    }),
  );
  activePageSvg.appendChild(
    el("path", {
      d: unifiedPath,
      fill: "url(#es-book-bottom-curl)",
    }),
  );
  const spreadClipId = "es-clip-spread";
  const spreadClip = el("clipPath", { id: spreadClipId });
  spreadClip.appendChild(el("path", { d: leftPath }));
  spreadClip.appendChild(el("path", { d: unifiedPath }));
  activePageSvg.appendChild(spreadClip);

  activePageSvg.appendChild(
    el("path", {
      class: "es-book-inner-highlight",
      d: unifiedPath,
      fill: "none",
      transform: "translate(-0.7, 0.7)",
      "clip-path": `url(#${spreadClipId})`,
    }),
  );

  const spineW = Math.min(60, (m.rightX - m.leftX) * 0.052);
  activePageSvg.appendChild(
    el("rect", {
      x: n(m.spineX - spineW / 2),
      y: n(m.topY),
      width: n(spineW),
      height: n(m.bottomY - m.topY + 4),
      fill: "url(#es-book-spine-fx)",
      "clip-path": `url(#${spreadClipId})`,
    }),
  );
  activePageSvg.appendChild(
    el("line", {
      class: "es-book-spine-line",
      x1: n(m.spineX),
      y1: n(m.topY + 5),
      x2: n(m.spineX),
      y2: n(m.bottomY + 3),
    }),
  );
}
