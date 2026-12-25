// Ink-dust dissipation animation for dismissed inline glosses.
// Honors prefers-reduced-motion: reduce by skipping canvas particle emission.

const REDUCED_MOTION = () =>
  Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);

const MAX_PARTICLES_PER_GLOSS = 140;
const MAX_TOTAL_PARTICLES = 420;

export const annotationSpanKey = (blockId, start, end) =>
  `${blockId}:${start}:${end}`;

export function glossNodesFor(article, index) {
  if (!article || !Number.isInteger(index) || index < 0) return [];
  const nodes = [];
  for (const node of article.querySelectorAll(
    `.page-leaf [data-annotation="${index}"] .gloss, .page-leaf .gloss[data-annotation="${index}"]`,
  )) {
    if (
      node.classList.contains("annotation-gloss-space") ||
      node.classList.contains("annotation-gloss-update")
    )
      continue;
    const style = getComputedStyle(node);
    if (style.visibility === "hidden" || style.display === "none") continue;
    nodes.push(node);
  }
  return nodes;
}

export function lastGlossRect(article, index) {
  let last = null;
  for (const node of glossNodesFor(article, index)) {
    for (const rect of node.getClientRects()) {
      if (rect.width > 0 && rect.height > 0) last = rect;
    }
  }
  return last;
}

function resolveGlossRgb(article) {
  const raw =
    getComputedStyle(article).getPropertyValue("--gloss").trim() ||
    getComputedStyle(document.documentElement).getPropertyValue("--gloss").trim() ||
    "#7b6a58";
  const probe = document.createElement("canvas");
  probe.width = probe.height = 1;
  const ctx = probe.getContext("2d");
  if (!ctx) return [123, 106, 88];
  ctx.fillStyle = raw;
  ctx.fillRect(0, 0, 1, 1);
  try {
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    if (a > 0) return [r, g, b];
  } catch {
    // Fall back to default ink tone if readback is unavailable.
  }
  return [123, 106, 88];
}

function piecesFromGlossNode(node) {
  const font = getComputedStyle(node).font;
  if (node.classList.contains("reflow-note-piece")) {
    const rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height) return [];
    return [
      {
        text: node.textContent || "",
        rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        font,
      },
    ];
  }
  const rects = [...node.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
  if (!rects.length) return [];
  const raw = node.textContent || "";
  if (rects.length === 1) {
    const r = rects[0];
    return [
      {
        text: `〈${raw}〉`,
        rect: { left: r.left, top: r.top, width: r.width, height: r.height },
        font,
      },
    ];
  }
  // Split wrapped gloss text across its line rects.
  const range = document.createRange();
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  const lines = [];
  let textNode;
  while ((textNode = walker.nextNode())) {
    let offset = 0;
    for (const ch of textNode.textContent) {
      range.setStart(textNode, offset);
      offset += ch.length;
      range.setEnd(textNode, offset);
      const r = [...range.getClientRects()].find((box) => box.width > 0 && box.height > 0);
      if (!r) continue;
      let line = lines.find((entry) => Math.abs(entry.top - r.top) < 4);
      if (!line) {
        line = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, text: "" };
        lines.push(line);
      } else {
        line.left = Math.min(line.left, r.left);
        line.top = Math.min(line.top, r.top);
        line.right = Math.max(line.right, r.right);
        line.bottom = Math.max(line.bottom, r.bottom);
      }
      line.text += ch;
    }
  }
  if (!lines.length) {
    const r = rects[0];
    return [
      {
        text: `〈${raw}〉`,
        rect: { left: r.left, top: r.top, width: r.width, height: r.height },
        font,
      },
    ];
  }
  lines[0].text = `〈${lines[0].text}`;
  lines[lines.length - 1].text = `${lines[lines.length - 1].text}〉`;
  return lines.map((line) => ({
    text: line.text,
    rect: {
      left: line.left,
      top: line.top,
      width: Math.max(1, line.right - line.left),
      height: Math.max(1, line.bottom - line.top),
    },
    font,
  }));
}

export function captureGlossTargets(article, reader) {
  const targets = new Map();
  if (!article || !reader?.annotations?.length) return targets;
  const rgb = resolveGlossRgb(article);
  const seenIndices = new Set();
  for (const node of article.querySelectorAll(".page-leaf [data-annotation]")) {
    const index = +node.dataset.annotation;
    if (!Number.isInteger(index) || seenIndices.has(index)) continue;
    seenIndices.add(index);
    const item = reader.annotations[index];
    if (!item?.block?.id) continue;
    const glossNodes = glossNodesFor(article, index);
    if (!glossNodes.length) continue;
    const pieces = glossNodes.flatMap(piecesFromGlossNode);
    if (!pieces.length) continue;
    const key = annotationSpanKey(item.block.id, item.start, item.end);
    const existing = targets.get(key);
    if (existing) existing.pieces.push(...pieces);
    else
      targets.set(key, {
        key,
        block_id: item.block.id,
        start: item.start,
        end: item.end,
        index,
        rgb,
        pieces,
      });
  }
  return targets;
}

function samplePieceParticles(piece, rgb, originX, originY, cap) {
  const w = Math.max(2, Math.ceil(piece.rect.width) + 4);
  const h = Math.max(2, Math.ceil(piece.rect.height) + 4);
  const off = document.createElement("canvas");
  off.width = w;
  off.height = h;
  const ctx = off.getContext("2d", { willReadFrequently: true });
  const points = [];
  if (ctx && piece.text) {
    ctx.font = piece.font;
    ctx.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
    ctx.textBaseline = "middle";
    ctx.fillText(piece.text, 2, h / 2);
    try {
      const data = ctx.getImageData(0, 0, w, h).data;
      const step = w * h > 3200 ? 3 : 2;
      for (let y = 0; y < h; y += step) {
        for (let x = 0; x < w; x += step) {
          const alpha = data[(y * w + x) * 4 + 3];
          if (alpha > 36) {
            points.push({
              x: piece.rect.left - originX + x - 2,
              y: piece.rect.top - originY + y - 2,
              a: alpha / 255,
            });
          }
        }
      }
    } catch {
      // Fallback handled below.
    }
  }
  if (!points.length) {
    const cols = Math.max(4, Math.min(18, Math.round(piece.rect.width / 4)));
    const rows = Math.max(2, Math.min(5, Math.round(piece.rect.height / 5)));
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        points.push({
          x: piece.rect.left - originX + ((col + 0.5) / cols) * piece.rect.width,
          y: piece.rect.top - originY + ((row + 0.5) / rows) * piece.rect.height,
          a: 0.78,
        });
      }
    }
  }
  if (points.length > cap) {
    const stride = points.length / cap;
    const sampled = [];
    for (let i = 0; i < cap; i++) sampled.push(points[Math.floor(i * stride)]);
    return sampled;
  }
  return points;
}

export function playGlossDust(snapshots, { signal } = {}) {
  if (!snapshots?.length || REDUCED_MOTION() || signal?.aborted) return null;
  const allPieces = snapshots.flatMap((snap) => snap.pieces);
  if (!allPieces.length) return null;

  const minX = Math.min(...allPieces.map((p) => p.rect.left));
  const minY = Math.min(...allPieces.map((p) => p.rect.top));
  const maxX = Math.max(...allPieces.map((p) => p.rect.left + p.rect.width));
  const maxY = Math.max(...allPieces.map((p) => p.rect.top + p.rect.height));

  const boxLeft = Math.max(0, Math.floor(minX - 24));
  const boxTop = Math.max(0, Math.floor(minY - 84));
  const boxRight = Math.min(window.innerWidth, Math.ceil(maxX + 108));
  const boxBottom = Math.min(window.innerHeight, Math.ceil(maxY + 28));
  const width = boxRight - boxLeft;
  const height = boxBottom - boxTop;
  if (width <= 0 || height <= 0) return null;

  const perGlossCap = Math.max(
    24,
    Math.min(MAX_PARTICLES_PER_GLOSS, Math.floor(MAX_TOTAL_PARTICLES / snapshots.length)),
  );
  const particles = [];
  for (const snap of snapshots) {
    const snapMinX = Math.min(...snap.pieces.map((p) => p.rect.left));
    const snapMaxX = Math.max(...snap.pieces.map((p) => p.rect.left + p.rect.width));
    const spanX = Math.max(12, snapMaxX - snapMinX);
    const perPieceCap = Math.max(8, Math.ceil(perGlossCap / snap.pieces.length));
    for (const piece of snap.pieces) {
      const sampled = samplePieceParticles(piece, snap.rgb, boxLeft, boxTop, perPieceCap);
      for (const pt of sampled) {
        const progressX = Math.max(0, Math.min(1, (pt.x + boxLeft - snapMinX) / spanX));
        const delay = progressX * 145 + Math.random() * 45;
        const duration = 480 + Math.random() * 90;
        const shade = 0.92 + Math.random() * 0.16;
        const r = Math.min(255, Math.round(snap.rgb[0] * shade));
        const g = Math.min(255, Math.round(snap.rgb[1] * shade));
        const b = Math.min(255, Math.round(snap.rgb[2] * shade));
        particles.push({
          x0: pt.x,
          y0: pt.y,
          vx: 16 + progressX * 14 + Math.random() * 24,
          vy: -(16 + Math.random() * 30),
          swirl: (Math.random() - 0.5) * 9,
          phase: Math.random() * Math.PI * 2,
          size: 1.05 + Math.random() * 1.25,
          alpha: Math.min(0.95, 0.5 + pt.a * 0.45),
          delay,
          duration,
          color: `${r},${g},${b}`,
        });
      }
    }
  }
  if (!particles.length) return null;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const canvas = document.createElement("canvas");
  canvas.className = "gloss-dust-canvas";
  canvas.setAttribute("aria-hidden", "true");
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  Object.assign(canvas.style, {
    position: "fixed",
    left: `${boxLeft}px`,
    top: `${boxTop}px`,
    width: `${width}px`,
    height: `${height}px`,
    pointerEvents: "none",
    zIndex: "90",
  });
  document.body.append(canvas);
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    canvas.remove();
    return null;
  }
  ctx.scale(dpr, dpr);

  let raf = 0;
  let stopped = false;
  const startedAt = performance.now();
  const stop = () => {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(raf);
    signal?.removeEventListener("abort", stop);
    canvas.remove();
  };
  signal?.addEventListener("abort", stop, { once: true });

  const frame = (now) => {
    if (stopped) return;
    const elapsed = now - startedAt;
    ctx.clearRect(0, 0, width, height);
    let alive = false;
    for (const p of particles) {
      if (elapsed < p.delay) {
        alive = true;
        ctx.fillStyle = `rgba(${p.color},${(p.alpha * 0.85).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(p.x0, p.y0, p.size * 0.85, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }
      const t = (elapsed - p.delay) / p.duration;
      if (t >= 1) continue;
      alive = true;
      const ease = 1 - (1 - t) ** 3;
      const fade = (1 - t) ** 1.55;
      const x = p.x0 + p.vx * ease + Math.sin(t * Math.PI * 2 + p.phase) * p.swirl * ease;
      const y = p.y0 + p.vy * ease;
      const radius = p.size * (1 - t * 0.45);
      ctx.fillStyle = `rgba(${p.color},${(p.alpha * fade).toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
    if (alive) raf = requestAnimationFrame(frame);
    else stop();
  };
  raf = requestAnimationFrame(frame);
  return stop;
}

/** Single source of truth for whether an annotation index can be lifted & dismissed by upward drag. */
export function canLiftGloss(article, reader, index) {
  if (!article || !Number.isInteger(index) || index < 0) return false;
  const item = reader?.annotations?.[index];
  if (!item?.block?.id || item.source === "curated-term") return false;
  return glossNodesFor(article, index).length > 0;
}

/**
 * Interactive real-time finger-tracking gloss dissipation session.
 * As the finger slides upward (progress 0 -> 1), ink grains progressively detach
 * and float upward right under the thumb; commit() immediately bursts them away
 * at 0ms delay, while cancel() smoothly re-coalesces them back into crisp text.
 */
export function createGlossLiftSession(article, reader, index, { signal } = {}) {
  if (!canLiftGloss(article, reader, index) || signal?.aborted) return null;
  const item = reader.annotations[index];
  const anchor = reader.anchorFor?.(item.block.id, item.start, item.end) || null;
  const glossNodes = glossNodesFor(article, index);

  // Reduced-motion fast path: zero pixel sampling and zero canvas allocation.
  if (REDUCED_MOTION()) {
    let settled = false;
    const restoreNodes = () => {
      for (const node of glossNodes) {
        if (node.isConnected) {
          node.style.visibility = "";
          node.style.opacity = "";
        }
      }
    };
    const cleanup = ({ restore = false } = {}) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (restore) restoreNodes();
    };
    const onAbort = () => cleanup({ restore: true });
    signal?.addEventListener("abort", onAbort, { once: true });
    return {
      anchor,
      restoreNodes,
      update(progress) {
        if (settled) return;
        const p = Math.max(0, Math.min(1, progress));
        for (const node of glossNodes) {
          if (node.isConnected) node.style.opacity = String(Math.max(0.15, 1 - p * 0.85));
        }
      },
      commit() {
        if (settled) return;
        for (const node of glossNodes) {
          if (node.isConnected) node.style.visibility = "hidden";
        }
        cleanup({ restore: false });
      },
      cancel() {
        cleanup({ restore: true });
      },
    };
  }

  const pieces = glossNodes.flatMap(piecesFromGlossNode);
  if (!pieces.length) return null;

  const rgb = resolveGlossRgb(article);
  const minX = Math.min(...pieces.map((p) => p.rect.left));
  const minY = Math.min(...pieces.map((p) => p.rect.top));
  const maxX = Math.max(...pieces.map((p) => p.rect.left + p.rect.width));
  const maxY = Math.max(...pieces.map((p) => p.rect.top + p.rect.height));

  const boxLeft = Math.max(0, Math.floor(minX - 36));
  const boxTop = Math.max(0, Math.floor(minY - 120));
  const boxRight = Math.min(window.innerWidth, Math.ceil(maxX + 96));
  const boxBottom = Math.min(window.innerHeight, Math.ceil(maxY + 28));
  const width = boxRight - boxLeft;
  const height = boxBottom - boxTop;
  if (width <= 0 || height <= 0) return null;

  const spanX = Math.max(12, maxX - minX);
  const perPieceCap = Math.max(12, Math.ceil(MAX_PARTICLES_PER_GLOSS / pieces.length));
  const particles = [];
  for (const piece of pieces) {
    const sampled = samplePieceParticles(piece, rgb, boxLeft, boxTop, perPieceCap);
    for (const pt of sampled) {
      const normX = Math.max(0, Math.min(1, (pt.x + boxLeft - minX) / spanX));
      const shade = 0.92 + Math.random() * 0.16;
      const r = Math.min(255, Math.round(rgb[0] * shade));
      const g = Math.min(255, Math.round(rgb[1] * shade));
      const b = Math.min(255, Math.round(rgb[2] * shade));
      particles.push({
        x0: pt.x,
        y0: pt.y,
        x: pt.x,
        y: pt.y,
        threshold: Math.random() * 0.32 + (1 - normX) * 0.14,
        liftY: 22 + Math.random() * 28,
        driftX: (Math.random() - 0.35) * 26,
        burstVx: 10 + normX * 18 + (Math.random() - 0.35) * 28,
        burstVy: -(34 + Math.random() * 44),
        swirl: (Math.random() - 0.5) * 10,
        phase: Math.random() * Math.PI * 2,
        size: 1.0 + Math.random() * 1.15,
        alpha: Math.min(0.95, 0.52 + pt.a * 0.43),
        curAlpha: Math.min(0.95, 0.52 + pt.a * 0.43),
        color: `${r},${g},${b}`,
      });
    }
  }
  if (!particles.length) return null;

  const reduced = false;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const canvas = document.createElement("canvas");
  canvas.className = "gloss-dust-canvas";
  canvas.setAttribute("aria-hidden", "true");
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  Object.assign(canvas.style, {
    position: "fixed",
    left: `${boxLeft}px`,
    top: `${boxTop}px`,
    width: `${width}px`,
    height: `${height}px`,
    pointerEvents: "none",
    zIndex: "90",
  });
  document.body.append(canvas);
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    canvas.remove();
    return null;
  }
  ctx.scale(dpr, dpr);

  // Seamlessly hand off visual ownership from static DOM gloss to live particle canvas.
  const hiddenNodes = [];
  for (const node of glossNodes) {
    hiddenNodes.push(node);
    node.style.visibility = "hidden";
  }

  let currentProgress = 0;
  let currentDx = 0;
  let raf = 0;
  let settled = false;

  const restoreNodes = () => {
    for (const node of hiddenNodes) {
      if (node.isConnected) {
        node.style.visibility = "";
        node.style.opacity = "";
      }
    }
  };

  const cleanup = ({ restore = false } = {}) => {
    if (settled) return;
    settled = true;
    cancelAnimationFrame(raf);
    signal?.removeEventListener("abort", onAbort);
    canvas.remove();
    if (restore) restoreNodes();
  };
  const onAbort = () => cleanup({ restore: true });
  signal?.addEventListener("abort", onAbort, { once: true });

  const renderProgress = (p, dx = 0) => {
    currentProgress = Math.max(0, Math.min(1, p));
    currentDx = dx;
    ctx.clearRect(0, 0, width, height);
    for (const pt of particles) {
      const localP = Math.max(0, Math.min(1, (currentProgress - pt.threshold) / Math.max(0.15, 1 - pt.threshold)));
      const ease = localP * localP * (3 - 2 * localP);
      const jitter = currentProgress > 0.04 ? Math.sin(pt.phase + currentProgress * 8) * (0.4 + localP * 1.4) : 0;
      pt.x = pt.x0 + pt.driftX * ease + currentDx * 0.22 * ease + jitter;
      pt.y = pt.y0 - pt.liftY * ease;
      const radius = pt.size * (1 - ease * 0.22);
      pt.curAlpha = pt.alpha * (1 - ease * 0.42);
      ctx.fillStyle = `rgba(${pt.color},${pt.curAlpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
  };

  renderProgress(0, 0);

  return {
    anchor,
    restoreNodes,
    update(progress, dx = 0) {
      if (settled) return;
      if (reduced) {
        currentProgress = Math.max(0, Math.min(1, progress));
        for (const node of hiddenNodes) {
          node.style.visibility = "";
          node.style.opacity = String(Math.max(0.2, 1 - currentProgress * 0.8));
        }
        return;
      }
      renderProgress(progress, dx);
    },
    cancel() {
      if (settled) return;
      if (reduced || currentProgress <= 0.02) {
        for (const node of hiddenNodes) node.style.opacity = "";
        cleanup({ restore: true });
        return;
      }
      const fromP = currentProgress;
      const fromDx = currentDx;
      const started = performance.now();
      const dur = 150;
      const step = (now) => {
        if (settled) return;
        const t = Math.min(1, (now - started) / dur);
        const ease = 1 - (1 - t) ** 3;
        renderProgress(fromP * (1 - ease), fromDx * (1 - ease));
        if (t < 1) raf = requestAnimationFrame(step);
        else cleanup({ restore: true });
      };
      raf = requestAnimationFrame(step);
    },
    commit() {
      if (settled) return;
      if (reduced) {
        for (const node of hiddenNodes) node.style.opacity = "";
        cleanup({ restore: false });
        return;
      }
      // Snapshot each grain's live finger-tracked coordinates so the burst continues
      // smoothly with ZERO jump and ZERO network delay.
      for (const pt of particles) {
        pt.bx = pt.x;
        pt.by = pt.y;
        pt.ba = pt.curAlpha;
      }
      const started = performance.now();
      const dur = 420;
      const step = (now) => {
        if (settled) return;
        const t = Math.min(1, (now - started) / dur);
        ctx.clearRect(0, 0, width, height);
        const ease = 1 - (1 - t) ** 3;
        const fade = (1 - t) ** 1.5;
        for (const pt of particles) {
          const x = pt.bx + pt.burstVx * ease + Math.sin(t * Math.PI * 2 + pt.phase) * pt.swirl * ease;
          const y = pt.by + pt.burstVy * ease;
          const radius = pt.size * (0.85 - t * 0.45);
          const a = pt.ba * fade;
          if (a <= 0.01) continue;
          ctx.fillStyle = `rgba(${pt.color},${a.toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(x, y, Math.max(0.4, radius), 0, Math.PI * 2);
          ctx.fill();
        }
        if (t < 1) raf = requestAnimationFrame(step);
        else cleanup({ restore: false });
      };
      raf = requestAnimationFrame(step);
    },
  };
}

export function activeKeysFromBlocks(blocks) {
  const keys = new Set();
  for (const block of blocks || []) {
    let offset = 0;
    for (const fragment of block.fragments || []) {
      const start = offset;
      offset += fragment.text.length;
      if (fragment.type !== "plain") {
        keys.add(annotationSpanKey(block.id, start, offset));
      }
    }
  }
  return keys;
}

/**
 * Reverse ink-particle gathering ("粒子占位聚合 -> 成注释") for adding a gloss ("需注释").
 * Runs immediately at tap time in parallel with the backend write (0ms added latency):
 * 1) Reserves the exact gloss slot inline (if it won't overflow the leaf) and glides following words aside;
 * 2) Spawns ink grains drifting inward from scattered offsets to coalesce across the placeholder box;
 * 3) On commit(), tightens particles into the newly materialized gloss; on cancel() (e.g. 503), cleanly rolls back.
 */
export function createGlossCoalesceSession(article, reader, anchor, noteText, { signal } = {}) {
  const leaf = article?.querySelector(".page-leaf");
  if (!article || !leaf || !anchor?.block_id || !noteText || signal?.aborted) return null;

  const targetWords = [...leaf.querySelectorAll("[data-word]")].filter(
    (w) =>
      w.dataset.sourceBlock === anchor.block_id &&
      Number(w.dataset.sourceStart) >= anchor.start &&
      Number(w.dataset.sourceEnd) <= anchor.end &&
      !w.closest("[data-annotation]"),
  );
  const lastWord = targetWords[targetWords.length - 1];
  if (!lastWord || !lastWord.parentNode) return null;

  // Capture following words' positions before inserting the invisible placeholder slot.
  const beforeFollowing = new Map();
  if (!REDUCED_MOTION()) {
    for (const w of leaf.querySelectorAll("[data-word]")) {
      if (w === lastWord || !(lastWord.compareDocumentPosition(w) & Node.DOCUMENT_POSITION_FOLLOWING)) {
        continue;
      }
      const rects = w.getClientRects();
      if (rects.length !== 1) continue;
      const r = rects[0];
      if (r.width > 0 && r.height > 0) beforeFollowing.set(w, { left: r.left, top: r.top });
    }
  }

  // Insert an invisible placeholder gloss slot immediately so following words glide aside at T=0ms.
  let slot = document.createElement("span");
  slot.className = "gloss gloss-coalesce-slot";
  slot.setAttribute("aria-hidden", "true");
  slot.style.visibility = "hidden";
  slot.textContent = noteText;
  lastWord.parentNode.insertBefore(slot, lastWord.nextSibling);

  // Overflow safety: if reserving inline would clip the leaf bottom, drop the inline slot
  // and just gather particles near the word's right edge while overflow reflow handles layout.
  const leafCss = getComputedStyle(leaf);
  const visibleBottom = leaf.getBoundingClientRect().bottom - (parseFloat(leafCss.paddingBottom) || 0) + 2;
  let clipped = leaf.scrollHeight > leaf.clientHeight + 2;
  if (!clipped) {
    const allWords = leaf.querySelectorAll("[data-word]");
    for (let i = allWords.length - 1; i >= Math.max(0, allWords.length - 20); i--) {
      const r = allWords[i].getBoundingClientRect();
      if (r.height > 0 && r.bottom > visibleBottom) {
        clipped = true;
        break;
      }
    }
  }
  let slotRects = [];
  if (clipped) {
    slot.remove();
    slot = null;
    const wr = lastWord.getBoundingClientRect();
    if (wr.width > 0 && wr.height > 0) {
      slotRects = [{ left: wr.right + 2, top: wr.top, width: Math.min(84, Math.max(36, noteText.length * 11)), height: wr.height }];
    }
  } else {
    slotRects = [...slot.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    // Smooth GPU FLIP glide for following words making room for the incoming gloss.
    for (const [w, prev] of beforeFollowing.entries()) {
      if (!w.isConnected) continue;
      const rects = w.getClientRects();
      if (rects.length !== 1) continue;
      const after = rects[0];
      const dx = prev.left - after.left;
      const dy = prev.top - after.top;
      if (Math.abs(dx) < 0.6 && Math.abs(dy) < 0.6) continue;
      const prevDisp = w.style.display;
      const prevWC = w.style.willChange;
      w.style.display = "inline-block";
      w.style.willChange = "transform";
      const anim = w.animate(
        [
          { transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)` },
          { transform: "translate3d(0, 0, 0)" },
        ],
        { duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      );
      const done = () => {
        w.style.display = prevDisp;
        w.style.willChange = prevWC;
      };
      anim.addEventListener("finish", done, { once: true });
      anim.addEventListener("cancel", done, { once: true });
    }
  }

  let settled = false;
  const removeSlot = () => {
    if (slot?.isConnected) slot.remove();
    slot = null;
  };

  if (REDUCED_MOTION() || !slotRects.length) {
    const cleanup = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", cleanup);
      removeSlot();
    };
    signal?.addEventListener("abort", cleanup, { once: true });
    return {
      removeSlot,
      commit: cleanup,
      cancel: cleanup,
    };
  }

  const rgb = resolveGlossRgb(article);
  const minX = Math.min(...slotRects.map((r) => r.left));
  const minY = Math.min(...slotRects.map((r) => r.top));
  const maxX = Math.max(...slotRects.map((r) => r.left + r.width));
  const maxY = Math.max(...slotRects.map((r) => r.top + r.height));

  const boxLeft = Math.max(0, Math.floor(minX - 54));
  const boxTop = Math.max(0, Math.floor(minY - 76));
  const boxRight = Math.min(window.innerWidth, Math.ceil(maxX + 86));
  const boxBottom = Math.min(window.innerHeight, Math.ceil(maxY + 42));
  const width = boxRight - boxLeft;
  const height = boxBottom - boxTop;
  if (width <= 0 || height <= 0) {
    removeSlot();
    return null;
  }

  // Generate evenly distributed placeholder target grains across the reserved gloss box
  // (reverse of playGlossDust: grains start scattered up-right and converge inward to form the slot).
  const particles = [];
  const totalCap = Math.min(96, Math.max(44, Math.round(((maxX - minX) * Math.max(12, maxY - minY)) / 18)));
  const perRectCap = Math.max(16, Math.ceil(totalCap / slotRects.length));
  for (const r of slotRects) {
    const cols = Math.max(5, Math.min(20, Math.round(r.width / 4.5)));
    const rows = Math.max(2, Math.min(4, Math.round(r.height / 5.5)));
    const step = Math.max(1, (cols * rows) / perRectCap);
    let acc = 0;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        acc += 1;
        if (acc < step) continue;
        acc -= step;
        const tx = r.left - boxLeft + ((col + 0.25 + Math.random() * 0.5) / cols) * r.width;
        const ty = r.top - boxTop + ((row + 0.22 + Math.random() * 0.56) / rows) * r.height;
        const shade = 0.9 + Math.random() * 0.18;
        const cr = Math.min(255, Math.round(rgb[0] * shade));
        const cg = Math.min(255, Math.round(rgb[1] * shade));
        const cb = Math.min(255, Math.round(rgb[2] * shade));
        particles.push({
          tx,
          ty,
          sx: tx + 18 + Math.random() * 44,
          sy: ty - (16 + Math.random() * 38),
          swirl: (Math.random() - 0.5) * 10,
          phase: Math.random() * Math.PI * 2,
          size: 1.05 + Math.random() * 1.15,
          alpha: 0.56 + Math.random() * 0.36,
          delay: Math.random() * 65,
          gatherDur: 240 + Math.random() * 90,
          color: `${cr},${cg},${cb}`,
          x: tx,
          y: ty,
        });
      }
    }
  }

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const canvas = document.createElement("canvas");
  canvas.className = "gloss-dust-canvas gloss-coalesce-canvas";
  canvas.setAttribute("aria-hidden", "true");
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  Object.assign(canvas.style, {
    position: "fixed",
    left: `${boxLeft}px`,
    top: `${boxTop}px`,
    width: `${width}px`,
    height: `${height}px`,
    pointerEvents: "none",
    zIndex: "65", // Right behind translucent .annotation-pop (z-index: 70) & above prose!
  });
  document.body.append(canvas);
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    canvas.remove();
    removeSlot();
    return null;
  }
  ctx.scale(dpr, dpr);

  let raf = 0;
  let phase = "gathering"; // gathering -> settling -> done
  let settleStarted = 0;
  let settledGlossEl = null;
  const startedAt = performance.now();

  const cleanup = ({ restoreSlot = false } = {}) => {
    if (settled) return;
    settled = true;
    cancelAnimationFrame(raf);
    signal?.removeEventListener("abort", onAbort);
    canvas.remove();
    if (restoreSlot) removeSlot();
    if (settledGlossEl?.isConnected) settledGlossEl.style.opacity = "";
  };
  const onAbort = () => cleanup({ restoreSlot: true });
  signal?.addEventListener("abort", onAbort, { once: true });

  const frame = (now) => {
    if (settled) return;
    ctx.clearRect(0, 0, width, height);
    const elapsed = now - startedAt;

    if (phase === "gathering") {
      // Drift inward into the placeholder rectangle and shimmer softly while waiting for write.
      for (const p of particles) {
        const t = Math.max(0, Math.min(1, (elapsed - p.delay) / p.gatherDur));
        const ease = 1 - (1 - t) ** 3;
        const holdWave = t >= 1 ? Math.sin((now - startedAt) * 0.012 + p.phase) * 1.15 : 0;
        p.x = p.sx + (p.tx - p.sx) * ease + Math.sin((1 - ease) * Math.PI * 1.6 + p.phase) * p.swirl * (1 - ease) + holdWave;
        p.y = p.sy + (p.ty - p.sy) * ease + Math.cos((now - startedAt) * 0.01 + p.phase) * (t >= 1 ? 0.75 : 0);
        const a = p.alpha * (0.25 + 0.75 * ease);
        const r = p.size * (1.18 - 0.25 * ease);
        ctx.fillStyle = `rgba(${p.color},${a.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.fill();
      }
      // Safety cap so a hung network call never runs indefinitely.
      if (elapsed > 8000) {
        cleanup({ restoreSlot: true });
        return;
      }
      raf = requestAnimationFrame(frame);
      return;
    }

    // phase === "settling": snap remaining particles cleanly into the crisp gloss text over 160ms!
    const settleDur = 160;
    const st = Math.max(0, Math.min(1, (now - settleStarted) / settleDur));
    const ease = 1 - (1 - st) ** 3;
    if (settledGlossEl?.isConnected) {
      settledGlossEl.style.opacity = String(Math.min(1, ease * 1.15));
    }
    const fade = (1 - st) ** 1.4;
    if (fade > 0.01) {
      for (const p of particles) {
        const x = p.x + (p.tx - p.x) * ease;
        const y = p.y + (p.ty - p.y) * ease;
        const r = p.size * (0.95 - 0.4 * st);
        ctx.fillStyle = `rgba(${p.color},${(p.alpha * fade).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(x, y, Math.max(0.4, r), 0, Math.PI * 2);
        ctx.fill();
      }
    }
    if (st < 1) raf = requestAnimationFrame(frame);
    else cleanup({ restoreSlot: false });
  };

  raf = requestAnimationFrame(frame);

  return {
    removeSlot,
    commit(realGlossEl = null) {
      if (settled) return;
      removeSlot();
      settledGlossEl = realGlossEl && realGlossEl.isConnected ? realGlossEl : null;
      if (settledGlossEl) settledGlossEl.style.opacity = "0";
      // Snapshot current live particle positions so handoff to settling has 0 jump.
      phase = "settling";
      settleStarted = performance.now();
    },
    cancel() {
      cleanup({ restoreSlot: true });
    },
  };
}

export function createGlossDustHooks({
  article,
  reader,
  controller,
  signal,
  focusReflow = false,
  playDust = true,
  onDisappeared = null,
}) {
  const beforeTargets = captureGlossTargets(article, reader);
  const blockOrder = new Map(
    (reader.doc.blocks || []).map((block, idx) => [block.id, idx]),
  );
  let disappeared = [];
  return {
    beforeDraw: (nextDoc) => {
      const nextBlocks = controller.applyAnnotations(
        nextDoc?.blocks || reader.sourceBlocks,
      );
      const nextKeys = activeKeysFromBlocks(nextBlocks);
      disappeared = [...beforeTargets.values()]
        .filter((snap) => !nextKeys.has(snap.key))
        .sort(
          (a, b) =>
            (blockOrder.get(a.block_id) ?? 0) -
              (blockOrder.get(b.block_id) ?? 0) || a.start - b.start,
        );
      if (!focusReflow) return;
      const units = [...article.querySelectorAll(".page-leaf [data-word]")];
      const firstSingle = disappeared.find((snap) =>
        units.some(
          (unit) =>
            unit.dataset.sourceBlock === snap.block_id &&
            +unit.dataset.sourceStart === snap.start &&
            +unit.dataset.sourceEnd === snap.end,
        ),
      );
      if (firstSingle) {
        const focusAnchor = reader.anchorFor(
          firstSingle.block_id,
          firstSingle.start,
          firstSingle.end,
        );
        if (focusAnchor) {
          reader.pages?.wordReflow?.focus(focusAnchor);
          if (reader.pages && !reader.pages.wordReflow?.eligible())
            reader.pages.pendingRetainedAnchor = focusAnchor;
        } else reader.pages?.wordReflow?.dispose();
      } else {
        reader.pages?.wordReflow?.dispose();
      }
    },
    afterDraw: () => {
      if (!disappeared.length) return;
      onDisappeared?.(disappeared);
      if (playDust) playGlossDust(disappeared, { signal });
    },
  };
}
