// Installed clients await the same save queues used by the browser before quitting.
export function installDesktopLifecycle() {
  const desktop = window.wiseReaderDesktop;
  if (!desktop?.nativeTrackpad) return;
  const targetElement = target => (target instanceof Element ? target : target?.parentElement || null);
  document.addEventListener("contextmenu", event => {
    if (!targetElement(event.target)?.closest('input, textarea, [contenteditable="true"]')) {
      event.preventDefault();
    }
  });
  // Only local scrollers with room left in the swipe direction may claim wheel
  // deltas; letting unclaimed swipes reach WKWebView rubber-bands the whole window.
  const canScroll = (el, axis, delta) => {
    const style = getComputedStyle(el);
    const overflow = axis === "x" ? style.overflowX : style.overflowY;
    if (el === document.documentElement || el === document.body) {
      if (axis === "x") return false;
      if (overflow === "hidden" || overflow === "clip") return false;
    } else if (!["auto", "scroll", "overlay"].includes(overflow)) {
      return false;
    }
    if (axis === "x") {
      if (el.scrollWidth <= el.clientWidth + 1) return false;
      if (delta < 0 && el.scrollLeft <= 0) return false;
      if (delta > 0 && el.scrollLeft + el.clientWidth >= el.scrollWidth - 1) return false;
      return true;
    }
    if (el.scrollHeight <= el.clientHeight + 1) return false;
    if (delta < 0 && el.scrollTop <= 0) return false;
    if (delta > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1) return false;
    return true;
  };
  window.addEventListener("wheel", event => {
    if (event.defaultPrevented || event.ctrlKey) return;
    const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
    const axis = horizontal ? "x" : "y";
    const delta = horizontal ? event.deltaX : event.deltaY;
    if (delta === 0) return;
    for (let el = targetElement(event.target); el; el = el.parentElement) {
      if (canScroll(el, axis, delta)) return;
    }
    event.preventDefault();
  }, { passive: false });
  desktop.prepareToClose = async () => {
    const pending = [];
    window.dispatchEvent(new CustomEvent("reader-before-close", {
      detail: { waitUntil: promise => pending.push(Promise.resolve(promise)) },
    }));
    let timeout;
    try {
      return await Promise.race([
        Promise.all(pending).then(results => results.every(value => value !== false)),
        new Promise(resolve => { timeout = setTimeout(() => resolve(false), 5000); }),
      ]);
    } catch { return false; }
    finally { clearTimeout(timeout); }
  };
}
