import { $ } from "./core.js";

const INTERACTIVE_SELECTOR = [
  "button",
  "a",
  "input",
  "textarea",
  "select",
  ".annotation-pop",
  "#tool-panel",
  "#reader-chrome",
  "#reading-selection",
  ".selection-handles",
  ".selection-handle",
  ".paragraph-actions",
  "#toast",
  ".reading-banner",
].join(",");

const WORD_SELECTOR = "[data-word],[data-annotation],.gloss,.bible-reference-fallback";

function canScrollHorizontally(target, deltaX) {
  for (let el = target instanceof Element ? target : target?.parentElement; el; el = el.parentElement) {
    if (el === document.body || el === document.documentElement) return false;
    const style = getComputedStyle(el);
    if (!["auto", "scroll", "overlay"].includes(style.overflowX)) continue;
    if (el.scrollWidth <= el.clientWidth + 1) continue;
    if (deltaX < 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true;
    if (deltaX > 0 && el.scrollLeft > 0) return true;
  }
  return false;
}

export function installReadingTouch(ctx) {
  const controller = new AbortController();
  let gesture = null;

  const activeReader = () => {
    const reader = ctx.reader;
    if (!reader || reader.scope?.signal.aborted || !reader.pages) return null;
    if (document.querySelector("dialog[open]")) return null;
    if (reader.focus?.isOpen?.()) return null;
    return reader;
  };

  const hasSelection = (reader) => {
    if (reader.selection) return true;
    const sel = window.getSelection?.();
    return Boolean(sel && !sel.isCollapsed && String(sel).trim().length > 0);
  };

  const onTouchStart = (ev) => {
    if (ev.touches.length !== 1) {
      if (gesture?.session) gesture.session.release(false, "touch-multitouch");
      gesture = null;
      return;
    }
    const reader = activeReader();
    if (!reader) return;
    const root = $(".reader");
    if (!root || !root.contains(ev.target)) return;
    const target = ev.target instanceof Element ? ev.target : ev.target?.parentElement;
    if (!target) return;
    if (target.closest(INTERACTIVE_SELECTOR) && !target.closest(".reading-edge-grip")) return;
    if (hasSelection(reader) || reader.popElement) return;
    const touch = ev.touches[0];
    gesture = {
      id: touch.identifier,
      reader,
      pages: reader.pages,
      target,
      startX: touch.clientX,
      startY: touch.clientY,
      lastX: touch.clientX,
      lastY: touch.clientY,
      startTime: performance.now(),
      lastTime: performance.now(),
      velocityX: 0,
      locked: "",
      direction: 0,
      session: null,
      travel: Math.max(200, Math.min(460, window.innerWidth * 0.65)),
      progress: 0,
    };
  };

  const findTouch = (touches, id) => {
    for (let idx = 0; idx < touches.length; idx++) {
      if (touches[idx].identifier === id) return touches[idx];
    }
    return null;
  };

  const onTouchMove = (ev) => {
    if (!gesture) return;
    if (ev.touches.length !== 1) {
      gesture.session?.release(false, "touch-multitouch");
      gesture = null;
      return;
    }
    const touch = findTouch(ev.touches, gesture.id);
    if (!touch) return;
    const dx = touch.clientX - gesture.startX;
    const dy = touch.clientY - gesture.startY;
    const now = performance.now();
    const dt = Math.max(1, now - gesture.lastTime);
    gesture.velocityX = (touch.clientX - gesture.lastX) / dt;
    gesture.lastX = touch.clientX;
    gesture.lastY = touch.clientY;
    gesture.lastTime = now;

    if (!gesture.locked) {
      if (Math.abs(dy) > 14 && Math.abs(dy) >= Math.abs(dx) * 0.9) {
        gesture.locked = "vertical";
        return;
      }
      if (Math.abs(dx) < 14) return;
      if (hasSelection(gesture.reader) || canScrollHorizontally(gesture.target, dx)) {
        gesture.locked = "vertical";
        return;
      }
      gesture.locked = "horizontal";
      gesture.direction = dx < 0 ? 1 : -1;
      if (gesture.pages.animating || gesture.pages.displayPending) {
        gesture.locked = "vertical";
        return;
      }
      gesture.session = gesture.pages.beginTurn(
        gesture.direction,
        gesture.startY,
        false,
        { allowOpenCard: true },
      );
      if (!gesture.session) {
        void gesture.pages.adjacent(gesture.direction, "touch-edge", { allowOpenCard: true });
        gesture.locked = "boundary";
        return;
      }
    }

    if (gesture.locked !== "horizontal" || !gesture.session) return;
    ev.preventDefault();
    const directionalDelta = gesture.direction > 0 ? -dx : dx;
    const progress = Math.max(0, Math.min(1, directionalDelta / gesture.travel));
    gesture.progress = progress;
    gesture.session.update(progress, Math.max(-120, Math.min(120, dy)), now);
  };

  const finishTouch = (cancelled) => {
    if (!gesture) return;
    const current = gesture;
    gesture = null;
    if (current.locked === "horizontal" && current.session) {
      const directionalVelocity = current.direction > 0 ? -current.velocityX : current.velocityX;
      const commit = !cancelled && (current.progress >= 0.28 || directionalVelocity > 0.45);
      current.session.release(commit, "touch-swipe");
      return;
    }
    if (cancelled || current.locked) return;
    const elapsed = performance.now() - current.startTime;
    const moved = Math.hypot(current.lastX - current.startX, current.lastY - current.startY);
    if (elapsed > 280 || moved > 10) return;
    if (current.target.closest(WORD_SELECTOR)) return;
    const width = window.innerWidth || 1;
    const ratio = current.startX / width;
    if (ratio < 0.16) {
      void current.pages.adjacent(-1, "touch-tap", { allowOpenCard: true });
    } else if (ratio > 0.84) {
      void current.pages.adjacent(1, "touch-tap", { allowOpenCard: true });
    } else if (!current.target.closest("[data-block]")) {
      $("#show-tools")?.click();
    }
  };

  document.addEventListener("touchstart", onTouchStart, {
    passive: true,
    signal: controller.signal,
  });
  document.addEventListener("touchmove", onTouchMove, {
    passive: false,
    signal: controller.signal,
  });
  document.addEventListener("touchend", () => finishTouch(false), {
    passive: true,
    signal: controller.signal,
  });
  document.addEventListener("touchcancel", () => finishTouch(true), {
    passive: true,
    signal: controller.signal,
  });

  return () => {
    finishTouch(true);
    controller.abort();
  };
}
