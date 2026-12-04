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
