import { $, api, local, Scope } from "../core.js";
import { actionIcon } from "../reading-action-icons.js";
import { sourceRuns } from "../selection-range.js";
import { bibleReferences } from "./bible-reference.js";

const versionKey = "bible-version";
const highlightName = "bible-reference";

function rects(citation) {
  return citation.ranges.flatMap((r) => [...r.getClientRects()]);
}

function mountPassage(pop, cardScope, body, ref) {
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
      const params = new URLSearchParams({
        version: version.id,
        book: ref.book,
        chapter: ref.chapter,
        start: ref.first,
        end: ref.last,
      });
      const passage = await api("/bible/passage?" + params, { signal });
      if (signal.aborted) return;
      $("h3", pop).textContent =
        `${passage.book_label} ${ref.chapter}:${ref.first}${ref.last === ref.first ? "" : "–" + ref.last}`;
      const verses = passage.verses.map(({ start, end, text }) => {
        const line = document.createElement("p");
        line.className = "meaning";
        const number = document.createElement("strong");
        number.textContent = start === end ? start : `${start}–${end}`;
        line.append(number, " ", text);
        return line;
      });
      body.replaceChildren(...verses);
      if (passage.missing_verses.length) {
        const missing = document.createElement("p");
        missing.className = "meta";
        missing.textContent =
          "此译本缺少经文节次：" + passage.missing_verses.join("、");
        body.append(missing);
      }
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
  const blocks = new Map(
    r.doc.blocks.map((block) => [String(block.id), block]),
  );
  const index = new Map();
  const marks = new Map();
  const layer = document.createElement("div");
  layer.className = "bible-references";
  const highlight = globalThis.CSS?.highlights && globalThis.Highlight;
  document.body.append(layer);
  let frame;
  let visible = new Set();
  function open(trigger, citation) {
    const rect = rects(citation)[0];
    if (!rect) return;
    const pop = document.createElement("section");
    pop.className = "annotation-pop";
    pop.dataset.annotationSource = "bible";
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
    const cardScope = r.mountAnchoredPop(trigger, pop, citation.anchor, {
      sourceRect: () => rects(citation)[0],
      scrollBody: body,
      restoreFocus: true,
    });
    mountPassage(pop, cardScope, body, citation);
    $(".close", pop).focus({ preventScroll: true });
  }

  function find(blockId) {
    if (!index.has(blockId)) {
      const block = blocks.get(blockId);
      index.set(
        blockId,
        block
          ? bibleReferences(block.text).map((ref) => ({
              ...ref,
              text: block.text.slice(ref.start, ref.end),
              anchor: r.anchorFor(block.id, ref.start, ref.end),
              ranges: [],
            }))
          : [],
      );
    }
    return index.get(blockId);
  }

  function positionMarks() {
    for (const [citation, mark] of marks) {
      const boxes = rects(citation);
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
    for (const run of sourceRuns(article)) {
      if (run.node.parentElement.closest("a,button,[data-annotation]"))
        continue;
      for (const citation of find(run.block.dataset.block)) {
        const start = Math.max(citation.start, run.start);
        const end = Math.min(citation.end, run.end);
        if (start >= end) continue;
        const range = document.createRange();
        range.setStart(run.node, start - run.start);
        range.setEnd(run.node, end - run.start);
        citation.ranges.push(range);
        visible.add(citation);
      }
    }
    if (highlight)
      CSS.highlights.set(
        highlightName,
        new Highlight(...[...visible].flatMap((c) => c.ranges)),
      );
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
      mark.className = highlight
        ? "bible-reference-button"
        : "bible-reference-button bible-reference-fallback";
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
  const observer = new MutationObserver(schedule);
  observer.observe(article, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  scope.on(
    article,
    "click",
    (ev) => {
      if (
        r.suppressWordClick ||
        r.selecting ||
        ev.detail !== 1 ||
        window.getSelection()?.toString() ||
        ev.target.closest("a,button,[data-annotation]")
      )
        return;
      const citation = [...visible].find((c) =>
        rects(c).some(
          (rect) =>
            ev.clientX >= rect.left &&
            ev.clientX <= rect.right &&
            ev.clientY >= rect.top &&
            ev.clientY <= rect.bottom,
        ),
      );
      if (!citation) return;
      ev.stopImmediatePropagation();
      open(marks.get(citation), citation);
    },
    { capture: true },
  );
  scope.on(r.events, "draw", schedule);
  scope.on(window, "resize", positionMarks);
  scope.on(window, "scroll", positionMarks, { capture: true, passive: true });
  scope.cleanup(() => {
    observer.disconnect();
    cancelAnimationFrame(frame);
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
  const unhook = ctx.hook("read", (r) => {
    disposeReader?.();
    const dispose = mountReader(r);
    disposeReader = dispose;
    r.scope.cleanup(dispose);
  });
  return () => {
    unhook();
    disposeReader?.();
  };
}
