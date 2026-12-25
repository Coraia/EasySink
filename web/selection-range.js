import { anchorSegments, combineSelection } from "./source-selection.js";

const nonSource = ".gloss,.annotation-gloss-space,.bookmark-marker,.note-marker";

export const isNonBodyBlock = (block) =>
  Boolean(block && (block.type === "footnote" || block.pdf_role));

function blockById(reader, id) {
  return reader?.pages?.blocks?.get(id) || reader?.doc?.blocks?.find((b) => b.id === id);
}

export function* sourceRuns(root = document.querySelector("#article")) {
  for (const block of root?.querySelectorAll("[data-block]:not([data-pdf-object])") || []) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let node, offset = +block.dataset.start;
    while ((node = walker.nextNode())) {
      if (node.parentElement.closest(nonSource)) continue;
      yield { node, block, start: offset, end: offset + node.length };
      offset += node.length;
    }
  }
}

function comparePoints(a, ao, b, bo) {
  const left = document.createRange(), right = document.createRange();
  left.setStart(a, ao); left.collapse(true);
  right.setStart(b, bo); right.collapse(true);
  return left.compareBoundaryPoints(Range.START_TO_START, right);
}

export function rangeAnchorFromPoints(reader, first, last) {
  const blocks = reader.doc.blocks;
  let a = blocks.findIndex(b => b.id === first.block_id);
  let b = blocks.findIndex(b => b.id === last.block_id);
  if (a < 0 || b < 0) return null;
  if (a > b || (a === b && first.offset > last.offset)) {
    [first, last] = [last, first]; [a, b] = [b, a];
  }
  const skipNonBody = !isNonBodyBlock(blocks[a]) && !isNonBodyBlock(blocks[b]);
  const parts = [];
  let length = 0;
  for (let i = a; i <= b; i++) {
    const block = blocks[i];
    if (skipNonBody && i > a && i < b && isNonBodyBlock(block)) continue;
    if (block.asset_url && ["image", "image_fallback", "formula", "table"].includes(block.type))
      throw Error("选区含原图引用，请选择连续的已识别文字。");
    const start = i === a ? first.offset : 0, end = i === b ? last.offset : block.text.length;
    if (end <= start) continue;
    length += end - start + (parts.length ? 2 : 0);
    if (length > 8000) throw Error("本次选区超过 8000 个字符，请缩短后重试");
    parts.push(reader.anchorFor(block.id, start, end));
  }
  return combineSelection(parts);
}

function intersectingSourceRuns(reader, range) {
  const runs = [];
  for (const run of sourceRuns()) {
    const { node, block, start } = run;
    if (!node.length ||
        comparePoints(range.endContainer, range.endOffset, node, 0) <= 0 ||
        comparePoints(range.startContainer, range.startOffset, node, node.length) >= 0) continue;
    const a = range.startContainer === node ? range.startOffset : 0;
    const b = range.endContainer === node ? range.endOffset : node.length;
    if (a >= b) continue;
    const block_id = block.dataset.block;
    runs.push({
      node,
      block,
      block_id,
      a,
      b,
      start: start + a,
      end: start + b,
      nonBody: isNonBodyBlock(blockById(reader, block_id)),
    });
  }
  return runs.some((r) => !r.nonBody) ? runs.filter((r) => !r.nonBody) : runs;
}

export function liveSelectionRanges(reader, range) {
  return intersectingSourceRuns(reader, range).map((run) => {
    const part = document.createRange();
    part.setStart(run.node, run.a);
    part.setEnd(run.node, run.b);
    return part;
  });
}

export function anchorFromDOMRange(reader, range) {
  // Native selection can start in the grammar slot or finish in paragraph
  // furniture. Intersect it with source text instead of rejecting its endpoints.
  if ([...document.querySelectorAll("#article [data-pdf-object]")].some(el => range.intersectsNode(el)))
    throw Error("选区含原图引用，请选择连续的已识别文字。");
  const kept = intersectingSourceRuns(reader, range);
  if (!kept.length) return null;
  const first = { block_id: kept[0].block_id, offset: kept[0].start };
  const last = { block_id: kept.at(-1).block_id, offset: kept.at(-1).end };
  return rangeAnchorFromPoints(reader, first, last);
}

function caretAt(x, y) {
  if (document.caretPositionFromPoint) {
    const p = document.caretPositionFromPoint(x, y);
    if (p) return { node: p.offsetNode, offset: p.offset };
  }
  const p = document.caretRangeFromPoint?.(x, y);
  return p ? { node: p.startContainer, offset: p.startOffset } : null;
}

// Keep native text nodes for drag recovery; never snap an endpoint to a word.
export function sourceCaretAt(x, y) {
  const point = caretAt(x, y);
  const element = point?.node.nodeType === 1 ? point.node : point?.node.parentElement;
  return element?.closest("#article [data-block]:not([data-pdf-object])") &&
    !element.closest(nonSource) ? point : null;
}

export function sourcePointAt(x, y, { skipNonBody = false, reader = null } = {}) {
  const ignored = (el) =>
    Boolean(skipNonBody && el && (el.classList.contains("footnote") || isNonBodyBlock(blockById(reader, el.dataset.block))));
  let point = caretAt(x, y);
  let element = point?.node.nodeType === 1 ? point.node : point?.node.parentElement;
  let block = element?.closest("#article [data-block]:not([data-pdf-object])");
  if (!block || element.closest(nonSource) || ignored(block)) {
    // Gaps between lines/paragraphs follow the nearest visible source edge.
    const choices = [...document.querySelectorAll("#article [data-block]:not([data-pdf-object])")]
      .filter((el) => !ignored(el))
      .map(el => ({ el, rect: el.getBoundingClientRect() }))
      .filter(({rect}) => rect.width && rect.height && rect.bottom > 0 && rect.top < innerHeight);
    const distance = r => Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom));
    choices.sort((a, b) => distance(a.rect) - distance(b.rect));
    const nearest = choices[0];
    if (!nearest) return null;
    point = caretAt(Math.max(nearest.rect.left + 1, Math.min(x, nearest.rect.right - 1)),
      Math.max(nearest.rect.top + 1, Math.min(y, nearest.rect.bottom - 1)));
    element = point?.node.nodeType === 1 ? point.node : point?.node.parentElement;
    block = element?.closest("#article [data-block]:not([data-pdf-object])");
  }
  if (!block || element.closest(nonSource) || ignored(block)) return null;
  const before = document.createRange();
  before.selectNodeContents(block);
  before.setEnd(point.node, point.offset);
  const contents = before.cloneContents();
  contents.querySelectorAll(nonSource).forEach(el => el.remove());
  return { block_id: block.dataset.block, offset: +block.dataset.start + contents.textContent.length };
}

// Han and kana have no spaces, so each character is its own word.
const WORD = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{M}\p{N}])+(?:['’-][\p{L}\p{M}\p{N}]+)*/gu;

/** The word around an offset. Past its last letter, its closing punctuation too. */
export function wordSpan(text, offset) {
  let at = offset;
  if (!/\S/.test(text[at] || "")) while (at > 0 && /\s/.test(text[at - 1])) at--;
  let start = at, end = at;
  while (start > 0 && /\S/.test(text[start - 1])) start--;
  while (end < text.length && /\S/.test(text[end])) end++;
  if (start === end) return null;
  const words = [...text.slice(start, end).matchAll(WORD)]
    .map((m) => ({ start: start + m.index, end: start + m.index + m[0].length }));
  const inside = words.find((w) => w.start <= at && at < w.end) || words.find((w) => w.end === at);
  if (inside) return inside;
  const before = words.findLast((w) => w.end < at), after = words.find((w) => w.start > at);
  if (before) return { start: before.start, end: after?.start ?? end };
  return { start, end: after?.end ?? end };
}

export function wordRangeAt(x, y, { skipNonBody = false, reader }) {
  const units = document.elementFromPoint(x, y)?.closest("#article .gloss")
    ?.closest("[data-annotation]").querySelectorAll(".source-unit");
  if (units?.length)
    return {
      block_id: units[0].dataset.sourceBlock,
      start: +units[0].dataset.sourceStart,
      end: +[...units].at(-1).dataset.sourceEnd,
    };
  const point = sourcePointAt(x, y, { skipNonBody, reader });
  const span = point && wordSpan(blockById(reader, point.block_id).text, point.offset);
  return span && { block_id: point.block_id, ...span };
}

/** The word a finger rests on; null over margins, line ends and other blank paper. */
export function pressedWordAt(x, y, reader) {
  const over = (el) => [...el.getClientRects()].some((r) => x >= r.left - 4 && x <= r.right + 4 && y >= r.top - 4 && y <= r.bottom + 4);
  const gloss = document.elementFromPoint(x, y)?.closest("#article .gloss");
  if (!gloss) {
    const caret = sourceCaretAt(x, y);
    if (caret?.node.nodeType !== Node.TEXT_NODE) return null;
    const letters = document.createRange();
    letters.setStart(caret.node, Math.max(0, caret.offset - 1));
    letters.setEnd(caret.node, Math.min(caret.node.length, caret.offset + 1));
    if (!over(letters)) return null;
  }
  return wordRangeAt(x, y, { reader });
}

export function edgeDirectionAt(x, y) {
  const leaves = [...document.querySelectorAll("#article > .page-leaf")];
  if (!leaves.length) return 0;
  const first = leaves[0].getBoundingClientRect();
  const last = leaves.at(-1).getBoundingClientRect();
  if (x >= last.right - 28 || (y >= last.bottom - 32 && x >= last.left)) return 1;
  if (x <= first.left + 28 || (y <= first.top + 32 && x <= first.right)) return -1;
  return 0;
}

export function spreadBoundaryPoint(reader, direction, { skipNonBody = false } = {}) {
  const blocks = [...document.querySelectorAll("#article [data-block]:not([data-pdf-object])")]
    .filter((el) => {
      const block = blockById(reader, el.dataset.block);
      return block && +el.dataset.end > +el.dataset.start && (!skipNonBody || !isNonBodyBlock(block));
    });
  if (!blocks.length) return null;
  const edge = direction > 0 ? blocks[0] : blocks.at(-1);
  return {
    block_id: edge.dataset.block,
    offset: direction > 0 ? +edge.dataset.end : +edge.dataset.start,
  };
}

export function nextSelectableFragmentAfter(reader, anchor) {
  const parts = anchorSegments(anchor);
  if (!parts.length) return null;
  const blocks = reader.doc.blocks;
  const firstBlock = blocks.find((b) => b.id === parts[0].block_id);
  const skipNonBody = !isNonBodyBlock(firstBlock);
  const last = parts.at(-1);
  const lastIdx = blocks.findIndex((b) => b.id === last.block_id);
  if (lastIdx < 0) return null;
  for (const el of document.querySelectorAll("#article [data-block]:not([data-pdf-object])")) {
    const id = el.dataset.block;
    const block = blockById(reader, id);
    if (!block || (skipNonBody && isNonBodyBlock(block))) continue;
    const start = +el.dataset.start, end = +el.dataset.end;
    if (end <= start) continue;
    const idx = blocks.findIndex((b) => b.id === id);
    if ((id === last.block_id && end > last.end) || idx > lastIdx) {
      return { block_id: id, offset: end };
    }
  }
  return null;
}

export function hasSelectableTextAfter(reader, anchor) {
  if (!anchor || anchor.kind === "image" || (anchor.quote?.length || 0) >= 8000) return false;
  const parts = anchorSegments(anchor);
  if (!parts.length) return false;
  const blocks = reader.doc.blocks;
  const firstBlock = blocks.find((b) => b.id === parts[0].block_id);
  const skipNonBody = !isNonBodyBlock(firstBlock);
  const last = parts.at(-1);
  const lastIdx = blocks.findIndex((b) => b.id === last.block_id);
  if (lastIdx < 0) return false;
  if (blocks[lastIdx].text.slice(last.end).trim()) return true;
  return blocks.slice(lastIdx + 1).some((b) =>
    b.text?.trim() &&
    !(b.asset_url && ["image", "image_fallback", "formula", "table"].includes(b.type)) &&
    (!skipNonBody || !isNonBodyBlock(b))
  );
}
