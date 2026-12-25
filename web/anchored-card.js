import { $, $$, Scope } from "./core.js";

/** Owns the single reader card shell and the lifetime of each card's content. */
export class AnchoredCard {
  constructor(reader) {
    this.reader = reader;
    this.state = "closed";
    this.key = null;
    this.pop = null;
    this.scope = null;
    this.protection = null;
  }

  isCurrent(scope) {
    return this.state !== "closed" && this.scope === scope && !scope.signal.aborted;
  }

  protect(scope, callback) {
    if (!this.isCurrent(scope)) return;
    this.protection = callback;
    scope.cleanup(() => {
      if (this.protection === callback) this.protection = null;
    });
  }

  canLeave() {
    return !this.protection || this.protection() !== false;
  }

  open({
    key,
    el,
    anchor,
    state = "ready",
    render,
    sourceRect = null,
    restoreFocus = false,
    keepOpenOnPointerDown = null,
    toggle = true,
  }) {
    if (this.state !== "closed" && this.key === key && toggle) {
      this.close();
      return null;
    }
    if (this.state !== "closed" && !this.canLeave()) return null;
    return this.mount({
      key, el, anchor, state, render, sourceRect, restoreFocus,
      keepOpenOnPointerDown, cancelLookup: true,
    });
  }

  update(key, { state = "ready", render }) {
    if (this.state === "closed" || this.key !== key) return null;
    return this.mount({ ...this.placement, key, state, render, cancelLookup: false });
  }

  mount({
    key, el, anchor, state, render, sourceRect, restoreFocus,
    keepOpenOnPointerDown, cancelLookup,
  }) {
    const reader = this.reader;
    this.scope?.dispose();
    if (cancelLookup) reader.interaction.cancelLookup();
    this.protection = null;
    const pop = this.pop || document.createElement("section");
    const scope = new Scope();
    this.pop = pop;
    this.scope = scope;
    this.state = state;
    this.key = key;
    this.placement = { el, anchor, sourceRect, restoreFocus, keepOpenOnPointerDown };
    reader.popElement = pop;
    reader.popAnchor = anchor;
    reader.popScope = scope;

    for (const attribute of [...pop.attributes]) {
      if (attribute.name !== "style") pop.removeAttribute(attribute.name);
    }
    pop._bibleGroup = null;
    pop.tabIndex = -1;
    if (!pop.isConnected) document.body.append(pop);
    const content = render(pop, scope) || {};
    const scrollBody = content.scrollBody || pop;
    pop.dataset.cardState = state;

    const selectionMenu = $("#reading-selection");
    if (selectionMenu) selectionMenu.hidden = true;
    let frame = 0;
    const place = () => {
      frame = 0;
      if (!this.isCurrent(scope)) return;
      const viewport = window.visualViewport;
      const left = (viewport?.offsetLeft || 0) + 14;
      const top = (viewport?.offsetTop || 0) + 14;
      const right = left + (viewport?.width || window.innerWidth) - 28;
      const bottom = top + (viewport?.height || window.innerHeight) - 28;
      pop.style.maxHeight = `${Math.max(1, bottom - top)}px`;
      const trigger = sourceRect ? null : el?.isConnected
        ? el
        : $$("#article .source-unit").find(unit =>
            unit.dataset.sourceBlock === anchor?.block_id &&
            +unit.dataset.sourceStart <= anchor.start &&
            +unit.dataset.sourceEnd > anchor.start);
      const rect = sourceRect ? sourceRect() : trigger?.getBoundingClientRect();
      if (!rect || rect.bottom < top || rect.top > bottom) {
        this.close();
        return;
      }
      const height = pop.offsetHeight;
      const below = rect.bottom + 12;
      const above = rect.top - height - 12;
      pop.style.left = `${Math.max(left, Math.min(right - pop.offsetWidth, rect.left))}px`;
      pop.style.top = `${Math.max(top, Math.min(bottom - height, below + height <= bottom || above < top ? below : above))}px`;
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(place);
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(pop);
    scope.on(reader.events, "draw", schedule);
    scope.on(window, "resize", schedule, { passive: true });
    scope.on(window, "scroll", schedule, { passive: true });
    scope.on(document, "scroll", schedule, { passive: true, capture: true });
    scope.on(window.visualViewport, "resize", schedule, { passive: true });
    scope.on(window.visualViewport, "scroll", schedule, { passive: true });
    scope.on(pop, "wheel", ev => {
      if (ev.ctrlKey) return;
      if (scrollBody !== pop && !scrollBody.contains(ev.target)) {
        ev.preventDefault();
        return;
      }
      const edge = ev.deltaY < 0
        ? scrollBody.scrollTop <= 0
        : scrollBody.scrollTop + scrollBody.clientHeight >= scrollBody.scrollHeight - 1;
      if ((ev.deltaY && edge) ||
          (ev.deltaX && (scrollBody === pop || Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) &&
            scrollBody.scrollWidth <= scrollBody.clientWidth + 1)) {
        ev.preventDefault();
      }
    }, { passive: false });
    scope.cleanup(() => {
      resize.disconnect();
      cancelAnimationFrame(frame);
    });

    const dismiss = () => {
      if (this.close()) el?.focus({ preventScroll: true });
    };
    scope.on($(".close", pop), "click", () => restoreFocus ? dismiss() : this.close());
    if (restoreFocus) scope.on(pop, "keydown", ev => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      dismiss();
    });
    scope.on(document, "keydown", ev => {
      if (!document.querySelector("dialog[open]") && ev.key === "Escape") dismiss();
    });
    scope.on(document, "pointerdown", ev => {
      if (document.querySelector("dialog[open]")) return;
      const outside = !pop.contains(ev.target) && !el?.contains(ev.target) &&
        !reader.isCardTargetAt(ev.target, ev.clientX, ev.clientY) &&
        !keepOpenOnPointerDown?.(ev);
      if (!outside) return;
      const onToast = Boolean(ev.target.closest("#toast"));
      if (ev.pointerType === "touch") {
        if (!$("#reading-stage")?.contains(ev.target)) {
          if (!onToast) reader.suppressNextSyntheticClickAt = performance.now();
          this.close();
        }
        return;
      }
      if (!onToast) reader.suppressNextSyntheticClickAt = performance.now();
      this.close();
    });
    place();
    reader.positionSelectionHandles?.();
    reader.emit?.("pop-open", { pop, scope, state });
    return { pop, scope };
  }

  close({ force = false } = {}) {
    if (this.state === "closed") return true;
    if (!force && !this.canLeave()) return false;
    const pop = this.pop;
    this.scope?.dispose();
    this.scope = null;
    this.protection = null;
    this.state = "closed";
    this.key = null;
    this.pop = null;
    pop?.remove();
    this.reader.popElement = null;
    this.reader.popAnchor = null;
    this.reader.popScope = null;
    this.reader.interaction.cancelLookup();
    const active = document.activeElement;
    if (active && $("#article")?.contains(active)) active.blur();
    this.reader.positionSelection?.();
    this.reader.emit?.("reading-uncovered");
    return true;
  }
}
