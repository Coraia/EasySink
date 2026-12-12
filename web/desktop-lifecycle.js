// Installed clients await the same save queues used by the browser before quitting.
export function installDesktopLifecycle() {
  const desktop = window.wiseReaderDesktop;
  if (!desktop?.nativeTrackpad) return;
  document.addEventListener("contextmenu", event => {
    if (!event.target.closest('input, textarea, [contenteditable="true"]')) event.preventDefault();
  });
  // The reader handles page turns first. Only local scrollers may pass
  // unclaimed sideways swipes to WebKit; the viewport would rubber-band.
  window.addEventListener("wheel", event => {
    if (event.defaultPrevented || Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
    for (let el = event.target; el && el !== document.body; el = el.parentElement) {
      if (el.scrollWidth > el.clientWidth && ["auto", "scroll"].includes(getComputedStyle(el).overflowX)) return;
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
