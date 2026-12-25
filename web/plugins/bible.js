import { $, api, local, Scope } from "../core.js";
import {
  flushHighlightRepaint,
  invalidateHighlightBlocks,
} from "../highlight-repaint.js";
import { actionIcon } from "../reading-action-icons.js";
import { clearRangeOverlay, paintRangeOverlay } from "../selection-overlay.js";
import { sourceRuns } from "../selection-range.js";
import {
  bibleReferences,
  bibleReferencesAcrossBlocks,
} from "./bible-reference.js";

const versionKey = "bible-version";
const highlightName = "bible-reference";
const hoverOverlay = {
  layerClass: "bible-hover-rects",
  rectClass: "bible-hover-rect",
};

function hasCustomHighlights() {
  return Boolean(globalThis.CSS?.highlights && globalThis.Highlight);
}

function rects(citation) {
  return citation.ranges.flatMap((r) => [...r.getClientRects()]);
}

function containsPoint(rect, { clientX, clientY }) {
  return (
    clientX >= rect.left &&
    clientX <= rect.right &&
    clientY >= rect.top &&
    clientY <= rect.bottom
  );
}

function mountPassage(pop, cardScope, body, refs) {
  const select = $(".bible-version select", pop);
  const notice = $(".bible-notice", pop);
  let pending;
  cardScope.cleanup(() => pending?.abort());
  async function show(version) {
    pending?.abort();
    const { signal } = (pending = new AbortController());
    notice.textContent = version.rights_notice;
    body.textContent = "正在加载经文…";
    body.scrollTop = 0;
    try {
      const results = await Promise.allSettled(
        refs.map((ref) => {
          const params = new URLSearchParams({
            version: version.id,
            book: ref.book,
            chapter: ref.chapter,
            start: ref.first,
            end: ref.last,
          });
          return api("/bible/passage?" + params, { signal });
        }),
      );
      if (signal.aborted) return;
      const passages = results.flatMap((result, i) =>
        result.status === "fulfilled"
          ? [{ passage: result.value, ref: refs[i] }]
          : [],
      );
      if (!passages.length) {
        const errors = results.map((result) => result.reason);
        throw (
          errors.find((error) => error.code === "version_unavailable") ??
          errors.find((error) => error.code !== "verse_not_found") ??
          errors[0]
        );
      }
      const multiChapter =
        new Set(passages.map(({ ref }) => ref.chapter)).size > 1;
      $("h3", pop).textContent = passages
        .map(
          ({ passage: { book_label }, ref: { chapter, first, last } }, i) => {
            const verses = first === last ? first : `${first}–${last}`;
            if (i === 0) return `${book_label} ${chapter}:${verses}`;
            if (chapter === passages[i - 1].ref.chapter) return `, ${verses}`;
            return `；${chapter}:${verses}`;
          },
        )
        .join("");
      body.replaceChildren(
        ...passages.flatMap(({ passage, ref }) => {
          const lines = passage.verses.map(({ start, end, text }) => {
            const line = document.createElement("p");
            line.className = "meaning";
            const number = document.createElement("strong");
            const verse = start === end ? start : `${start}–${end}`;
            number.textContent = multiChapter
              ? `${ref.chapter}:${verse}`
              : verse;
            line.append(number, " ", text);
            return line;
          });
          if (passage.missing_verses.length) {
            const missing = document.createElement("p");
            missing.className = "meta";
            missing.textContent =
              "此译本缺少经文节次：" +
              passage.missing_verses
                .map((verse) => ref.chapter + ":" + verse)
                .join("、");
            lines.push(missing);
          }
          return lines;
        }),
      );
      body.scrollTop = 0;
    } catch (error) {
      if (signal.aborted) return;
      body.textContent = error.message;
    }
  }
  async function loadVersions() {
    body.textContent = "正在加载译本…";
    try {
      const { default_version, versions } = await api("/bible/versions", {
        signal: cardScope.signal,
      });
      if (cardScope.signal.aborted) return;
      select.replaceChildren(...versions.map((v) => new Option(v.label, v.id)));
      const saved = versions.find((v) => v.id === local.get(versionKey));
      select.value = saved?.id ?? default_version;
      select.disabled = false;
      cardScope.on(select, "change", () => {
        local.set(versionKey, select.value);
        show(versions.find((v) => v.id === select.value));
      });
      show(versions.find((v) => v.id === select.value));
    } catch (error) {
      if (!cardScope.signal.aborted) body.textContent = error.message;
    }
  }
  loadVersions();
}

function mountReader(r) {
  const scope = new Scope();
  const article = $("#article");
  const marks = new Map();
  const layer = document.createElement("div");
  layer.className = "bible-references";
  const highlight = hasCustomHighlights();
  const hoverRects = new Map();
  let hovered;
  document.body.append(layer);
  let frame;
  let visible = new Set();
  let previousPaintedBlocks = new Set();
  function open(trigger, citation) {
    const rect = rects(citation)[0];
    if (!rect) return;
    setHoveredCitation();
    const anchor = r.anchorFor(citation.blockId, citation.start, citation.end);
    const group = citation.group || [citation];
    const key = "bible:" + group.map(part => `${part.blockId}:${part.start}:${part.end}`).join("|");
    return r.anchoredCard.open({
      key,
      el: trigger,
      anchor,
      sourceRect: () => rects(citation)[0],
      restoreFocus: true,
      keepOpenOnPointerDown: citationAt,
      render: (pop, cardScope) => {
        pop.className = "annotation-pop";
        pop.dataset.annotationSource = "bible";
        pop._bibleGroup = citation.group || null;
        pop.dataset.readerLocalScroll = "";
        pop.setAttribute("role", "dialog");
        pop.setAttribute("aria-label", "圣经经文");
        pop.innerHTML = `<header class="word-card-title"><h3></h3>
          <button class="close" aria-label="关闭经文">${actionIcon("close")}</button></header>
          <label class="bible-version">译本<select disabled></select></label>
          <div class="bible-verses" role="region" aria-label="经文正文" aria-live="polite" tabindex="0"></div>
          <p class="bible-notice"></p>`;
        $("h3", pop).textContent = citation.text;
        const body = $(".bible-verses", pop);
        mountPassage(pop, cardScope, body, citation.passages);
        pop.focus({ preventScroll: true });
        return { scrollBody: body };
      },
    });
  }
  function setHoveredCitation(citation) {
    if (hovered === citation) return;
    hovered = citation;
    const parts = citation?.group ?? (citation ? [citation] : []);
    const ranges = parts.flatMap((part) => part.ranges ?? []);
    paintRangeOverlay(article, ranges, hoverOverlay);
  }

  function positionMarks() {
    setHoveredCitation();
    hoverRects.clear();
    for (const [citation, mark] of marks) {
      const boxes = rects(citation);
      hoverRects.set(citation, boxes);
      const box = boxes.at(-1);
      mark.hidden = !box || box.bottom < 0 || box.top > innerHeight;
      if (mark.hidden) continue;
      Object.assign(mark.style, {
        left: box.left + "px",
        top: box.top + "px",
        width: box.width + "px",
        height: box.height + "px",
      });
    }
  }
  function draw() {
    frame = undefined;
    for (const citation of visible) citation.ranges = [];
    visible = new Set();
    const tails = new Map();
    const paintedBlocks = new Set();
    for (const run of sourceRuns(article)) {
      if (run.node.parentElement.closest("a,button,[data-annotation]"))
        continue;
      for (const citation of r.pages.plainSourceRanges.get(
        run.block.dataset.block,
      ) || []) {
        const start = Math.max(citation.start, run.start);
        const end = Math.min(citation.end, run.end);
        if (start >= end) continue;
        const tail = tails.get(citation);
        const adjacent = tail?.block === run.block && tail.end === start;
        const range = adjacent
          ? citation.ranges.at(-1)
          : document.createRange();
        if (!adjacent) {
          range.setStart(run.node, start - run.start);
          citation.ranges.push(range);
        }
        range.setEnd(run.node, end - run.start);
        tails.set(citation, { block: run.block, end });
        visible.add(citation);
        paintedBlocks.add(run.block);
      }
    }
    if (highlight) {
      CSS.highlights.set(
        highlightName,
        new Highlight(...[...visible].flatMap((c) => c.ranges)),
      );
      const affected = new Set([...previousPaintedBlocks, ...paintedBlocks]);
      if (affected.size) invalidateHighlightBlocks(affected);
      previousPaintedBlocks = paintedBlocks;
    }
    for (const [citation, mark] of marks) {
      if (!visible.has(citation)) {
        mark.remove();
        marks.delete(citation);
      }
    }
    for (const citation of visible) {
      if (marks.has(citation)) continue;
      const mark = document.createElement("button");
      mark.type = "button";
      mark.className = "bible-reference-button";
      mark.setAttribute("aria-label", "查看经文 " + citation.text);
      mark.addEventListener("click", () => open(mark, citation));
      marks.set(citation, mark);
      layer.append(mark);
    }
    positionMarks();
  }
  const schedule = () => {
    frame ??= requestAnimationFrame(draw);
  };
  const isOverlayNode = (node) =>
    Boolean(
      node?.classList?.contains("selection-rects") ||
        node?.classList?.contains(hoverOverlay.layerClass),
    );
  const isOverlayMutation = (record) =>
    Boolean(
      record.target.closest?.(`.selection-rects, .${hoverOverlay.layerClass}`),
    ) ||
    (record.type === "childList" &&
      [...record.addedNodes, ...record.removedNodes].every(isOverlayNode));
  const observer = new MutationObserver((records) => {
    if (records.every(isOverlayMutation)) return;
    schedule();
  });
  observer.observe(article, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  function citationAt(ev) {
    if (
      !article.contains(ev.target) ||
      ev.target.closest("a,button,[data-annotation]")
    )
      return;
    return [...visible].find((c) =>
      rects(c).some((rect) => containsPoint(rect, ev)),
    );
  }
  function handleCitationClick(ev) {
    if (
      r.suppressWordClick ||
      r.selecting ||
      ev.detail !== 1 ||
      window.getSelection()?.toString()
    )
      return false;
    const citation = citationAt(ev);
    if (!citation) return false;
    ev.stopImmediatePropagation();
    open(marks.get(citation), citation);
    return true;
  }
  r.handleOutsidePopClick = handleCitationClick;
  r.hasBibleCitationAt = (target, clientX, clientY) =>
    Boolean(citationAt({ target, clientX, clientY }));
  r.openBibleCitationAt = (target, clientX, clientY) => {
    const citation = citationAt({ target, clientX, clientY });
    if (!citation) return false;
    open(marks.get(citation), citation);
    return true;
  };
  r.openBibleCitationTarget = target => {
    const button = target.closest?.(".bible-reference-button");
    const entry = button && [...marks].find(([, mark]) => mark === button);
    if (!entry) return false;
    open(entry[1], entry[0]);
    return true;
  };
  scope.on(article, "click", handleCitationClick, { capture: true });
  scope.on(article, "pointermove", (ev) => {
    if (ev.pointerType === "mouse" && !ev.buttons) {
      for (const [citation, boxes] of hoverRects) {
        if (boxes.some((box) => containsPoint(box, ev))) {
          setHoveredCitation(citation);
          return;
        }
      }
    }
    setHoveredCitation();
  });
  scope.on(article, "pointerleave", () => setHoveredCitation());
  scope.on(window, "blur", () => setHoveredCitation());
  scope.on(r.events, "draw", schedule);
  scope.on(window, "resize", positionMarks);
  scope.on(window, "scroll", positionMarks, { capture: true, passive: true });
  scope.cleanup(() => {
    delete r.handleOutsidePopClick;
    delete r.hasBibleCitationAt;
    delete r.openBibleCitationAt;
    delete r.openBibleCitationTarget;
    observer.disconnect();
    cancelAnimationFrame(frame);
    previousPaintedBlocks.clear();
    flushHighlightRepaint();
    hovered = undefined;
    clearRangeOverlay(article, hoverOverlay.layerClass);
    layer.remove();
    globalThis.CSS?.highlights?.delete(highlightName);
    if (r.popElement?.dataset.annotationSource === "bible") r.closePop();
  });
  draw();
  return () => {
    if (!scope.signal.aborted) scope.dispose();
  };
}

export function install(ctx) {
  let disposeReader;
  const unprepare = ctx.hook("prepare-reading", (r) => {
    const index = new Map();
    let cachedBlocks = null;
    let cachedVersion = null;
    let cachedByBlock = new Map();
    if (!hasCustomHighlights()) r.plainSourceClass = "bible-reference-fallback";
    r.plainSourceRanges = (block) => {
      const blocks = r.doc?.blocks;
      if (blocks?.length) {
        if (blocks !== cachedBlocks || r.doc.version !== cachedVersion) {
          cachedBlocks = blocks;
          cachedVersion = r.doc.version;
          cachedByBlock = bibleReferencesAcrossBlocks(blocks);
          for (const citations of cachedByBlock.values()) {
            for (const citation of citations) citation.ranges = [];
          }
        }
        return cachedByBlock.get(block.id) || [];
      }
      const cached = index.get(block.id);
      if (cached?.text === block.text) return cached.citations;
      const citations = bibleReferences(block.text).map((ref) => ({
        ...ref,
        blockId: block.id,
        text: block.text.slice(ref.start, ref.end),
        ranges: [],
      }));
      index.set(block.id, { text: block.text, citations });
      return citations;
    };
  });
  const unhook = ctx.hook("read", (r) => {
    disposeReader?.();
    const dispose = mountReader(r);
    disposeReader = dispose;
    r.scope.cleanup(dispose);
  });
  return () => {
    unprepare();
    unhook();
    disposeReader?.();
  };
}
