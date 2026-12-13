// Shared paint-only tile invalidation for WKWebView CSS Custom Highlights
// (#172, #175). One scheduler owns [data-block] opacity nudges across plugins
// so overlapping selection, bible, and notes mutations never clobber each
// other's reset. A two-frame rAF guarantees at least one painted frame with
// opacity 0.999 even when triggered from input events or async callbacks
// (where a single rAF runs before style/paint of the current frame).

const pendingBlocks = new Set();
let frame1 = 0;
let frame2 = 0;

function cancelFrames() {
  if (frame1) {
    cancelAnimationFrame(frame1);
    frame1 = 0;
  }
  if (frame2) {
    cancelAnimationFrame(frame2);
    frame2 = 0;
  }
}

export function blocksFromRanges(ranges) {
  const blocks = new Set();
  for (const range of ranges) {
    for (const node of [range.startContainer, range.endContainer]) {
      const el = node?.nodeType === 1 ? node : node?.parentElement;
      const block = el?.closest("[data-block]");
      if (block?.isConnected) blocks.add(block);
    }
  }
  return blocks;
}

export function flushHighlightRepaint() {
  cancelFrames();
  for (const block of pendingBlocks) {
    if (block.isConnected) block.style.opacity = "";
  }
  pendingBlocks.clear();
}

export function invalidateHighlightBlocks(blocks) {
  let added = false;
  for (const block of blocks) {
    if (!block?.isConnected) continue;
    pendingBlocks.add(block);
    block.style.opacity = "0.999";
    added = true;
  }
  if (!added) return;
  cancelFrames();
  frame1 = requestAnimationFrame(() => {
    frame1 = 0;
    frame2 = requestAnimationFrame(() => {
      frame2 = 0;
      for (const block of pendingBlocks) {
        if (block.isConnected) block.style.opacity = "";
      }
      pendingBlocks.clear();
    });
  });
}
