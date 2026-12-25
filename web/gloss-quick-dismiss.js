import { $, toast } from "./core.js";
import {
  createGlossDustHooks,
  lastGlossRect,
} from "./gloss-dust.js";
import {
  isFeedbackInFlight,
  submitUsageFeedback,
} from "./collections-feedback.js";
import { isCompactSinglePage } from "./mobile-gloss-reflow.js";
import { childScope } from "./collections-store.js";

const HOVER_LEAVE_MS = 130;
const BADGE_SIZE = 26;
const WEB_DOUBLE_CLICK_MS = 500;

export function installGlossQuickDismiss(reader, store, controller, scope) {
  const stage = $("#reading-stage");
  const article = $("#article");
  if (!stage || !article) return;

  const badge = document.createElement("button");
  badge.type = "button";
  badge.className = "gloss-dismiss-badge";
  badge.dataset.glossDismiss = "";
  badge.setAttribute("aria-label", "标为认识，不再自动标注");
  badge.title = "标为认识，不再自动标注";
  badge.hidden = true;
  badge.innerHTML = '<span class="gloss-dismiss-dot" aria-hidden="true">×</span>';
  stage.append(badge);

  let activeIndex = null;
  let hideTimer = 0;
  let pendingDismiss;

  const cancelDismiss = () => {
    pendingDismiss?.dispose();
    pendingDismiss = null;
  };

  const cancelHide = () => {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = 0;
    }
  };

  const hide = () => {
    cancelHide();
    activeIndex = null;
    badge.hidden = true;
    delete badge.dataset.annotation;
  };

  const scheduleHide = () => {
    if (badge.hidden || hideTimer) return;
    hideTimer = setTimeout(hide, HOVER_LEAVE_MS);
  };

  const canHover = () =>
    !scope.signal.aborted &&
    controller.loaded &&
    !reader.popElement &&
    !reader.panelId &&
    !reader.focus?.isOpen() &&
    !reader.pages?.animating &&
    !reader.selecting &&
    !document.querySelector("dialog[open]") &&
    !window.getSelection()?.toString();

  const canDismiss = (item) => item?.block?.id && item.source !== "curated-term";

  const placeBadge = (index) => {
    const item = reader.annotations?.[index];
    if (!canDismiss(item)) return false;
    const anchor = reader.anchorFor(item.block.id, item.start, item.end);
    if (!anchor || isFeedbackInFlight(reader.doc.id, anchor)) return false;
    const rect = lastGlossRect(article, index);
    if (!rect) return false;
    const cx = rect.right + 4;
    const cy = rect.top - 2;
    const left = Math.max(
      4,
      Math.min(window.innerWidth - BADGE_SIZE - 4, cx - BADGE_SIZE / 2),
    );
    const top = Math.max(
      4,
      Math.min(window.innerHeight - BADGE_SIZE - 4, cy - BADGE_SIZE / 2),
    );
    badge.style.left = `${left}px`;
    badge.style.top = `${top}px`;
    badge.dataset.annotation = String(index);
    badge.hidden = false;
    activeIndex = index;
    return true;
  };

  const dismiss = async (index, { skipDust = false, expectedAnchor = null, onError = null } = {}) => {
    if (scope.signal.aborted || !controller.loaded) {
      onError?.();
      return false;
    }
    let item = reader.annotations?.[index];
    // Anchor-bound identity: if reflow shifted reader.annotations mid-drag, resolve by
    // the exact source anchor captured at gesture start instead of a stale array index!
    if (expectedAnchor?.block_id) {
      const matchesAnchor = (a) =>
        a?.block?.id === expectedAnchor.block_id &&
        a.start === expectedAnchor.start &&
        a.end === expectedAnchor.end;
      if (!matchesAnchor(item)) {
        item = (reader.annotations || []).find(matchesAnchor);
      }
    }
    if (!canDismiss(item)) {
      onError?.();
      return false;
    }
    if (!skipDust && !lastGlossRect(article, index)) {
      onError?.();
      return false;
    }
    const anchor = reader.anchorFor(item.block.id, item.start, item.end);
    if (!anchor || isFeedbackInFlight(reader.doc.id, anchor)) {
      onError?.();
      return false;
    }

    hide();
    const compactSinglePage = isCompactSinglePage(reader);
    const dustHooks = compactSinglePage
      ? skipDust
        ? {}
        : createGlossDustHooks({
            article,
            reader,
            controller,
            signal: scope.signal,
            focusReflow: false,
            playDust: true,
          })
      : createGlossDustHooks({
          article,
          reader,
          controller,
          signal: scope.signal,
          focusReflow: true,
          playDust: !skipDust,
        });

    try {
      await reader.learning?.captureFocused(anchor);
      if (scope.signal.aborted) return false;
      const wordLabel = String(item.target || anchor.quote || "").trim();
      const isPhrase = item.kind === "phrase" || /\s/.test(anchor.quote.trim());
      const prefix = wordLabel ? `「${wordLabel}」` : "";
      await submitUsageFeedback({
        reader,
        store,
        controller,
        anchor,
        action: "known",
        scopeId: "default",
        note: "",
        detail: "",
        target: item.target || anchor.quote,
        message: isPhrase
          ? `${prefix}已标为认识；此短语之后不再自动注释`
          : `${prefix}已标为认识；之后不再自动注释`,
        preserveLayout: !compactSinglePage,
        ...dustHooks,
      });
      if (!scope.signal.aborted) {
        reader.emit("annotation-dismissed", { anchor, target: wordLabel });
      }
      return true;
    } catch (error) {
      onError?.();
      if (!scope.signal.aborted) toast(error.message, { error: true });
      return false;
    }
  };

  scope.on(article, "pointermove", (ev) => {
    if (ev.pointerType === "touch") return;
    if (!canHover()) {
      hide();
      return;
    }
    const target = ev.target instanceof Element ? ev.target : null;
    const host = target?.closest("[data-annotation]");
    if (!host) {
      scheduleHide();
      return;
    }
    const index = +host.dataset.annotation;
    if (!Number.isInteger(index)) {
      scheduleHide();
      return;
    }
    cancelHide();
    if (!placeBadge(index)) scheduleHide();
  });

  scope.on(article, "pointerleave", () => scheduleHide());
  scope.on(article, "pointerdown", () => hide());
  scope.on(badge, "pointerenter", () => cancelHide());
  scope.on(badge, "pointerleave", () => scheduleHide());
  scope.on(badge, "pointerdown", (ev) => {
    ev.stopPropagation();
  });
  scope.on(badge, "click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const index = activeIndex;
    if (Number.isInteger(index)) void dismiss(index);
  });

  for (const name of [
    "draw",
    "before-page",
    "before-selection",
    "position",
    "pop-open",
  ]) {
    scope.on(reader.events, name, () => {
      hide();
      cancelDismiss();
    });
  }
  scope.on(window, "scroll", hide, { passive: true });
  scope.on(document, "scroll", hide, { passive: true, capture: true });
  scope.on(window, "resize", hide, { passive: true });
  scope.on(window.visualViewport, "resize", hide, { passive: true });
  scope.on(document, "keydown", (ev) => {
    if (ev.key === "Escape") {
      hide();
      cancelDismiss();
    }
  });

  const quickDismissAnnotation = (el, ev) => {
    if (scope.signal.aborted || !controller.loaded) return false;
    const index = +el?.dataset?.annotation;
    if (!canDismiss(reader.annotations?.[index]) || !lastGlossRect(article, index)) return false;
    ev.preventDefault();
    cancelDismiss();
    const pending = (pendingDismiss = childScope(scope));
    pending.on(document, "pointerdown", cancelDismiss, { capture: true });
    pending.on(document, "dblclick", cancelDismiss, { capture: true });
    pending.on(document, "selectionchange", () => {
      if (!getSelection()?.isCollapsed) cancelDismiss();
    });
    const delay = window.wiseReaderDesktop?.doubleClickIntervalMs ?? WEB_DOUBLE_CLICK_MS;
    const timer = setTimeout(() => {
      cancelDismiss();
      void dismiss(index);
    }, delay + 1);
    pending.cleanup(() => clearTimeout(timer));
    return true;
  };
  reader.quickDismissAnnotation = quickDismissAnnotation;
  reader.dismissAnnotationNow = (index, opts) => dismiss(index, opts);

  scope.cleanup(() => {
    cancelDismiss();
    hide();
    badge.remove();
    if (reader.quickDismissAnnotation === quickDismissAnnotation) {
      delete reader.quickDismissAnnotation;
    }
    delete reader.dismissAnnotationNow;
  });
}
