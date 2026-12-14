const MIN_RECT_SIZE = 0.5;
const ROW_OVERLAP_RATIO = 0.4;
const MERGE_GAP_PX = 3;

function belongsToRow(row, rect) {
  const overlap = Math.min(row.bottom, rect.bottom) - Math.max(row.top, rect.top);
  const minHeight = Math.min(row.bottom - row.top, rect.bottom - rect.top);
  return minHeight > 0 && overlap >= minHeight * ROW_OVERLAP_RATIO;
}

function mergeHostRects(rects) {
  const rows = [];
  for (const rect of rects) {
    const match = rows.find((row) => belongsToRow(row, rect));
    if (match) {
      match.top = Math.min(match.top, rect.top);
      match.bottom = Math.max(match.bottom, rect.bottom);
      match.segments.push([rect.left, rect.right]);
    } else {
      rows.push({
        top: rect.top,
        bottom: rect.bottom,
        segments: [[rect.left, rect.right]],
      });
    }
  }
  const boxes = [];
  for (const row of rows) {
    row.segments.sort((leftSeg, rightSeg) => leftSeg[0] - rightSeg[0]);
    const merged = [];
    for (const [left, right] of row.segments) {
      const prev = merged.at(-1);
      if (prev && left - prev[1] <= MERGE_GAP_PX) {
        prev[1] = Math.max(prev[1], right);
      } else {
        merged.push([left, right]);
      }
    }
    const height = row.bottom - row.top;
    for (const [left, right] of merged) {
      boxes.push({
        left,
        top: row.top,
        width: right - left,
        height,
      });
    }
  }
  return boxes;
}

export function clearRangeOverlay(article, layerClass = "selection-rects") {
  if (!article) return;
  for (const layer of article.querySelectorAll(`.${layerClass}`)) {
    layer.remove();
  }
}

export function paintRangeOverlay(
  article,
  ranges,
  { layerClass = "selection-rects", rectClass = "selection-rect" } = {},
) {
  if (!article) return;
  if (!ranges?.length) {
    clearRangeOverlay(article, layerClass);
    return;
  }
  const hostRects = new Map();
  for (const range of ranges) {
    const startEl =
      range.startContainer?.nodeType === 1
        ? range.startContainer
        : range.startContainer?.parentElement;
    if (!startEl?.isConnected) continue;
    if (getComputedStyle(startEl).visibility === "hidden") continue;
    const host = startEl.closest(".page-leaf") || article;
    let bucket = hostRects.get(host);
    if (!bucket) {
      bucket = [];
      hostRects.set(host, bucket);
    }
    for (const rect of range.getClientRects()) {
      if (rect.width < MIN_RECT_SIZE || rect.height < MIN_RECT_SIZE) continue;
      bucket.push({
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
      });
    }
  }

  for (const existing of article.querySelectorAll(`.${layerClass}`)) {
    const host = existing.parentElement;
    if (!host || !hostRects.get(host)?.length) {
      existing.remove();
    }
  }

  for (const [host, rects] of hostRects.entries()) {
    if (!rects.length) continue;
    const hostBox = host.getBoundingClientRect();
    const offsetX = host.scrollLeft - hostBox.left - host.clientLeft;
    const offsetY = host.scrollTop - hostBox.top - host.clientTop;
    let layer = host.querySelector(`:scope > .${layerClass}`);
    if (!layer) {
      layer = document.createElement("div");
      layer.className = layerClass;
      layer.setAttribute("aria-hidden", "true");
      host.prepend(layer);
    }
    const boxes = mergeHostRects(rects);
    for (let index = 0; index < boxes.length; index += 1) {
      const box = boxes[index];
      let rectNode = layer.children[index];
      if (!rectNode) {
        rectNode = document.createElement("i");
        rectNode.className = rectClass;
        layer.append(rectNode);
      }
      rectNode.style.left = `${(box.left + offsetX).toFixed(2)}px`;
      rectNode.style.top = `${(box.top + offsetY).toFixed(2)}px`;
      rectNode.style.width = `${box.width.toFixed(2)}px`;
      rectNode.style.height = `${box.height.toFixed(2)}px`;
    }
    while (layer.children.length > boxes.length) {
      layer.lastElementChild.remove();
    }
  }
}

export function clearSelectionOverlay(article) {
  clearRangeOverlay(article, "selection-rects");
}

export function paintSelectionOverlay(article, ranges) {
  paintRangeOverlay(article, ranges, {
    layerClass: "selection-rects",
    rectClass: "selection-rect",
  });
}
