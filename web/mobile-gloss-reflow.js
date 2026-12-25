// Zero-flash in-place gloss mutation & GPU FLIP reflow for compact single-page mobile.
// Preserves 100% of preceding words at 0px shift while smoothly sliding only following words.

import { $, e } from "./core.js";
import { captureAnnotationLayout } from "./annotation-layout.js";

const REDUCED_MOTION = () =>
  Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);

const FLIP_DURATION_MS = 240;
const FLIP_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const MATERIALIZE_CLASS_MS = 740;

export const isCompactSinglePage = (reader) =>
  Boolean(window.matchMedia?.("(max-width: 959px)")?.matches) &&
  (reader?.pages?.count ?? 1) === 1;

const spanKey = (blockId, start, end) => `${blockId}:${start}:${end}`;

function resolveAnnotationSpan(el, prevAnnotations) {
  const idx = Number(el.dataset.annotation);
  if (Number.isInteger(idx) && prevAnnotations?.[idx]?.block?.id) {
    const item = prevAnnotations[idx];
    return { blockId: item.block.id, start: item.start, end: item.end };
  }
  if (el.dataset.staleBlock && el.dataset.staleStart !== undefined && el.dataset.staleEnd !== undefined) {
    return {
      blockId: el.dataset.staleBlock,
      start: Number(el.dataset.staleStart),
      end: Number(el.dataset.staleEnd),
    };
  }
  const words = [...el.querySelectorAll("[data-word]")];
  if (!words.length) return null;
  const blockId = words[0].dataset.sourceBlock;
  if (!blockId) return null;
  let start = Infinity;
  let end = -Infinity;
  for (const w of words) {
    const s = Number(w.dataset.sourceStart);
    const en = Number(w.dataset.sourceEnd);
    if (Number.isFinite(s) && s < start) start = s;
    if (Number.isFinite(en) && en > end) end = en;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return { blockId, start, end };
}

function unwrapAnnotationElement(el) {
  const parent = el.parentNode;
  if (!parent) return;
  const sourceText = el.querySelector(":scope > .source-text");
  if (sourceText) {
    while (sourceText.firstChild) {
      parent.insertBefore(sourceText.firstChild, el);
    }
  }
  el.remove();
}

function wrapWordsInAnnotation(blockEl, item, index, animateMaterialize, signal) {
  const candidates = [...blockEl.querySelectorAll("[data-word]")].filter(
    (w) =>
      !w.closest("[data-annotation],[data-stale-dismissed]") &&
      Number(w.dataset.sourceStart) >= item.start &&
      Number(w.dataset.sourceEnd) <= item.end,
  );
  if (!candidates.length) return null;
  const first = candidates[0];
  const last = candidates[candidates.length - 1];
  const parent = first.parentNode;
  if (!parent || parent !== last.parentNode) return null;

  const wrapper = document.createElement("span");
  wrapper.className = animateMaterialize ? "annotation is-gloss-entering" : "annotation";
  wrapper.setAttribute("role", "button");
  wrapper.setAttribute("tabindex", "0");
  wrapper.dataset.target = item.target || "";
  wrapper.dataset.kind = item.kind || "word";
  wrapper.dataset.annotation = String(index);
  if (item.source) wrapper.dataset.annotationSource = item.source;
  const sourceSlice = item.block?.text?.slice(item.start, item.end) || item.text || "";
  wrapper.setAttribute("aria-label", `${sourceSlice}：${item.note || ""}`);

  const sourceSpan = document.createElement("span");
  sourceSpan.className = "source-text";
  const glossSpan = document.createElement("span");
  glossSpan.className = "gloss";
  glossSpan.setAttribute("aria-hidden", "true");
  glossSpan.textContent = item.note || "";

  parent.insertBefore(wrapper, first);
  let cursor = first;
  while (cursor) {
    const next = cursor === last ? null : cursor.nextSibling;
    sourceSpan.append(cursor);
    cursor = next;
  }
  wrapper.append(sourceSpan, glossSpan);

  if (animateMaterialize && !REDUCED_MOTION()) {
    const timer = setTimeout(() => {
      wrapper.classList.remove("is-gloss-entering");
    }, MATERIALIZE_CLASS_MS);
    signal?.addEventListener("abort", () => clearTimeout(timer), { once: true });
  }
  return wrapper;
}

export function applyMobileInPlaceGlossUpdate({
  reader,
  nextDoc,
  focusAnchor = null,
  animateMaterialize = false,
}) {
  const article = $("#article");
  const pages = reader?.pages;
  const leaf = article?.querySelector(".page-leaf");
  if (
    !article ||
    !pages ||
    !leaf ||
    pages.count !== 1 ||
    pages.displayPending ||
    pages.animating ||
    !nextDoc ||
    nextDoc.id !== reader.doc.id ||
    nextDoc.version !== reader.doc.version ||
    reader.scope.signal.aborted
  ) {
    return { applied: false };
  }

  const prevAnnotations = reader.annotations ? [...reader.annotations] : [];
  const blockOrder = new Map(
    (reader.doc.blocks || []).map((block, idx) => [block.id, idx]),
  );
  const focusOrder =
    focusAnchor?.block_id && blockOrder.has(focusAnchor.block_id)
      ? blockOrder.get(focusAnchor.block_id)
      : -1;
  const focusStart = Number.isFinite(focusAnchor?.start) ? focusAnchor.start : 0;

  const isStrictlyBeforeFocus = (blockId, end) => {
    if (focusOrder < 0) return false;
    const ord = blockOrder.get(blockId);
    if (ord === undefined) return false;
    return ord < focusOrder || (ord === focusOrder && end <= focusStart);
  };

  // 1. Capture pre-mutation positions of all existing words & annotations on the live leaf.
  const beforeRects = new Map();
  for (const el of leaf.querySelectorAll("[data-word], [data-annotation]")) {
    if (el.closest(".reflow-moving,[aria-hidden='true']")) continue;
    const rects = el.getClientRects();
    if (!rects.length) continue;
    const r = rects[0];
    if (r.width <= 0 || r.height <= 0) continue;
    beforeRects.set(el, {
      left: r.left,
      top: r.top,
      singleLine: rects.length === 1,
    });
  }

  // Remove any temporary pre-write coalesce placeholder BEFORE measuring or wrapping
  // so the real gloss seamlessly occupies its exact slot with zero secondary jump.
  for (const slot of leaf.querySelectorAll(".gloss-coalesce-slot")) {
    slot.remove();
  }

  // Record existing annotation DOM nodes and their source spans BEFORE mutating reader.annotations.
  const existingNodes = [...leaf.querySelectorAll("[data-annotation], [data-stale-dismissed]")].map(
    (el) => ({ el, span: resolveAnnotationSpan(el, prevAnnotations) }),
  );

  // 2. Sync document & annotation registry WITHOUT touching #article DOM.
  reader.doc = nextDoc;
  reader.sourceBlocks = nextDoc.blocks;
  reader.doc.blocks =
    reader.collectionsController?.applyAnnotations(reader.sourceBlocks) ||
    reader.sourceBlocks;
  pages.indexSource({ preserveAnnotations: false });

  // Build lookup of active annotations across blocks currently visible on the leaf.
  const visibleBlockEls = new Map();
  for (const blockEl of leaf.querySelectorAll("[data-block]")) {
    const id = blockEl.dataset.block;
    if (!id) continue;
    if (!visibleBlockEls.has(id)) visibleBlockEls.set(id, []);
    visibleBlockEls.get(id).push(blockEl);
  }
  const activeByKey = new Map();
  for (const blockId of visibleBlockEls.keys()) {
    for (const frag of pages.fragments.get(blockId) || []) {
      if (frag.type === "plain" || !Number.isInteger(frag.annotation)) continue;
      const item = reader.annotations[frag.annotation];
      if (!item) continue;
      activeByKey.set(spanKey(blockId, frag.start, frag.end), {
        item,
        index: frag.annotation,
      });
    }
  }

  let removedCount = 0;
  let addedCount = 0;
  const createdGlossEls = [];
  const handledKeys = new Set();

  // 3. Pass A: update or unwrap existing annotation spans on the current leaf.
  for (const { el, span } of existingNodes) {
    if (!el.isConnected || !span) continue;
    const key = spanKey(span.blockId, span.start, span.end);
    const active = activeByKey.get(key);
    if (active) {
      handledKeys.add(key);
      const wasStale = el.hasAttribute("data-stale-dismissed");
      delete el.dataset.staleDismissed;
      delete el.dataset.staleBlock;
      delete el.dataset.staleStart;
      delete el.dataset.staleEnd;
      el.classList.add("annotation");
      el.dataset.annotation = String(active.index);
      el.dataset.target = active.item.target || "";
      el.dataset.kind = active.item.kind || "word";
      el.setAttribute("role", "button");
      el.setAttribute("tabindex", "0");
      if (active.item.source) el.dataset.annotationSource = active.item.source;
      else delete el.dataset.annotationSource;
      const gloss = el.querySelector(":scope > .gloss");
      if (gloss) {
        gloss.style.visibility = "";
        gloss.style.opacity = "";
        if (gloss.textContent !== (active.item.note || "")) {
          gloss.textContent = active.item.note || "";
        }
      }
      if (wasStale && animateMaterialize && !REDUCED_MOTION()) {
        el.classList.add("is-gloss-entering");
        const timer = setTimeout(() => el.classList.remove("is-gloss-entering"), MATERIALIZE_CLASS_MS);
        reader.scope.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      }
      continue;
    }

    // Annotation disappeared!
    if (isStrictlyBeforeFocus(span.blockId, span.end)) {
      // Preserve 0.00px movement for EVERY word before focusAnchor on the current page.
      // Mark stale so tapping it never reads a stale annotation index and falls through to word lookup.
      el.dataset.staleDismissed = "1";
      el.dataset.staleBlock = span.blockId;
      el.dataset.staleStart = String(span.start);
      el.dataset.staleEnd = String(span.end);
      delete el.dataset.annotation;
      el.removeAttribute("role");
      el.removeAttribute("tabindex");
      const gloss = el.querySelector(":scope > .gloss");
      if (gloss) {
        gloss.style.visibility = "";
        gloss.style.opacity = "";
      }
      continue;
    }

    unwrapAnnotationElement(el);
    removedCount += 1;
  }

  // 4. Pass B: wrap newly added annotations on visible blocks.
  for (const [key, { item, index }] of activeByKey.entries()) {
    if (handledKeys.has(key)) continue;
    if (isStrictlyBeforeFocus(item.block.id, item.end)) continue;
    const containers = visibleBlockEls.get(item.block.id) || [];
    for (const blockEl of containers) {
      const bStart = Number(blockEl.dataset.start);
      const bEnd = Number(blockEl.dataset.end);
      if (item.start < bStart || item.end > bEnd) continue;
      const created = wrapWordsInAnnotation(
        blockEl,
        item,
        index,
        animateMaterialize,
        reader.scope.signal,
      );
      if (created) {
        addedCount += 1;
        const g = created.querySelector(":scope > .gloss");
        if (g) createdGlossEls.push(g);
        break;
      }
    }
  }

  // 5. Overflow guard: measure the constrained .page-leaf container (NOT .reading-prose, which
  // expands with its content) AND verify no word extends past the visible leaf bottom padding.
  // If adding a gloss overflows, let caller fall back to clean source-aligned reflow so zero words clip.
  if (addedCount > 0) {
    const leafCss = getComputedStyle(leaf);
    const padBottom = parseFloat(leafCss.paddingBottom) || 0;
    const leafRect = leaf.getBoundingClientRect();
    const visibleBottom = leafRect.bottom - padBottom + 2;
    let wordClipped = false;
    const words = leaf.querySelectorAll("[data-word]");
    for (let i = words.length - 1; i >= Math.max(0, words.length - 24); i--) {
      const r = words[i].getBoundingClientRect();
      if (r.height > 0 && r.bottom > visibleBottom) {
        wordClipped = true;
        break;
      }
    }
    if (leaf.scrollHeight > leaf.clientHeight + 2 || wordClipped) {
      return { applied: false, overflowed: true };
    }
  }

  // 6. Refresh reader metadata, presentation snapshot & mark canonical pagination dirty.
  // Capture snapshot BEFORE FLIP transforms so WebGL textures see resting geometry.
  const metaEl = $("#annotation-meta");
  if (metaEl) metaEl.textContent = `${reader.doc.annotation_count} 处辅助理解`;
  const densityHint = $("#density-hint");
  if (densityHint) {
    densityHint.textContent = reader.doc.forced_count
      ? `${reader.doc.automatic_count} 处自动辅助 + ${reader.doc.forced_count} 处你保留的注释；保留词不会占用自动辅助名额。`
      : reader.doc.automatic_count < reader.doc.automatic_budget
        ? "当前档位的可用注释已全部显示；‘多’会扩大词汇解释范围。"
        : "轻点词注查看释义，长按文字可选取、查词。";
  }

  pages.wordReflow?.dispose?.();
  const snapshots = captureAnnotationLayout(pages);
  if (snapshots) {
    pages.annotationLayout = snapshots;
  }
  pages.canonicalDirty = true;
  pages.displayRevision = pages.annotationRevision;
  pages.viewIdentity = null;
  pages.presentationPrefetch = new Map();
  pages.painter.invalidate();
  pages.clearRanges();
  reader.collectionsController?.paint(article);
  pages.navigationUI({ geometry: false });
  pages.markStable();

  // 7. Smooth 60fps GPU FLIP glide ONLY for following words that actually moved.
  if (!REDUCED_MOTION() && (removedCount > 0 || addedCount > 0)) {
    const moving = [];
    for (const [el, before] of beforeRects.entries()) {
      if (!el.isConnected || !before.singleLine) continue;
      // Only animate individual words (never double-animate an annotation wrapper AND its child word).
      if (!el.matches("[data-word]")) continue;
      const bId = el.dataset.sourceBlock;
      const wEnd = Number(el.dataset.sourceEnd);
      if (isStrictlyBeforeFocus(bId, wEnd)) continue;
      const rects = el.getClientRects();
      if (rects.length !== 1) continue;
      const after = rects[0];
      const dx = before.left - after.left;
      const dy = before.top - after.top;
      if (Math.abs(dx) < 0.6 && Math.abs(dy) < 0.6) continue;
      moving.push({ el, dx, dy });
    }
    for (const { el, dx, dy } of moving) {
      const prevDisplay = el.style.display;
      const prevWillChange = el.style.willChange;
      el.style.display = "inline-block";
      el.style.willChange = "transform";
      const anim = el.animate(
        [
          { transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)` },
          { transform: "translate3d(0, 0, 0)" },
        ],
        { duration: FLIP_DURATION_MS, easing: FLIP_EASING },
      );
      const cleanup = () => {
        el.style.display = prevDisplay;
        el.style.willChange = prevWillChange;
      };
      anim.addEventListener("finish", cleanup, { once: true });
      anim.addEventListener("cancel", cleanup, { once: true });
      reader.scope.signal.addEventListener(
        "abort",
        () => {
          anim.cancel();
          cleanup();
        },
        { once: true },
      );
    }
  }

  // Warm WebGL page-turn textures right after the FLIP glide completes so the next turn is instant.
  const navAtMutation = pages.navigation;
  const revAtMutation = pages.annotationRevision;
  const warmTimer = setTimeout(() => {
    if (
      reader.scope.signal.aborted ||
      pages.navigation !== navAtMutation ||
      pages.annotationRevision !== revAtMutation ||
      pages.animating
    ) {
      return;
    }
    pages.painter.warm();
    pages.warmRanges();
  }, FLIP_DURATION_MS + 40);
  reader.scope.signal.addEventListener("abort", () => clearTimeout(warmTimer), { once: true });

  return { applied: true, removedCount, addedCount, createdGlossEls };
}
