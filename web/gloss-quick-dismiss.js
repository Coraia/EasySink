import { $, toast } from "./core.js";
import {
  annotationSpanKey,
  captureGlossTargets,
  lastGlossRect,
  playGlossDust,
} from "./gloss-dust.js";
import {
  isFeedbackInFlight,
  submitUsageFeedback,
} from "./collections-feedback.js";
import { childScope } from "./collections-store.js";

const HOVER_LEAVE_MS = 130;
const BADGE_SIZE = 26;
const WEB_DOUBLE_CLICK_MS = 500;

function activeKeysFromBlocks(blocks) {
  const keys = new Set();
  for (const block of blocks || []) {
    let offset = 0;
    for (const fragment of block.fragments || []) {
      const start = offset;
      offset += fragment.text.length;
      if (fragment.type !== "plain") {
        keys.add(annotationSpanKey(block.id, start, offset));
      }
    }
  }
  return keys;
}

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

  const dismiss = async (index) => {
    if (scope.signal.aborted || !controller.loaded) return false;
    const item = reader.annotations?.[index];
    if (!canDismiss(item)) return false;
    if (!lastGlossRect(article, index)) return false;
    const anchor = reader.anchorFor(item.block.id, item.start, item.end);
    if (!anchor || isFeedbackInFlight(reader.doc.id, anchor)) return false;

    hide();
    const beforeTargets = captureGlossTargets(article, reader);
    const blockOrder = new Map(
      (reader.doc.blocks || []).map((block, idx) => [block.id, idx]),
    );
    let disappeared = [];

    try {
      await reader.learning?.captureFocused(anchor);
      if (scope.signal.aborted) return false;
      const isPhrase = item.kind === "phrase" || /\s/.test(anchor.quote.trim());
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
          ? "已标为认识；此短语后续不再自动标注"
          : "已标为认识；后续不再自动标注",
        beforeDraw: (nextDoc) => {
          const nextBlocks = controller.applyAnnotations(
            nextDoc?.blocks || reader.sourceBlocks,
          );
          const nextKeys = activeKeysFromBlocks(nextBlocks);
          disappeared = [...beforeTargets.values()]
            .filter((snap) => !nextKeys.has(snap.key))
            .sort(
              (a, b) =>
                (blockOrder.get(a.block_id) ?? 0) -
                  (blockOrder.get(b.block_id) ?? 0) || a.start - b.start,
            );
          const units = [...article.querySelectorAll(".page-leaf [data-word]")];
          const firstSingle = disappeared.find((snap) =>
            units.some(
              (unit) =>
                unit.dataset.sourceBlock === snap.block_id &&
                +unit.dataset.sourceStart === snap.start &&
                +unit.dataset.sourceEnd === snap.end,
            ),
          );
          if (firstSingle) {
            const focusAnchor = reader.anchorFor(
              firstSingle.block_id,
              firstSingle.start,
              firstSingle.end,
            );
            if (focusAnchor) {
              reader.pages?.wordReflow?.focus(focusAnchor);
              if (reader.pages && !reader.pages.wordReflow?.eligible())
                reader.pages.pendingRetainedAnchor = focusAnchor;
            } else reader.pages?.wordReflow?.dispose();
          } else {
            reader.pages?.wordReflow?.dispose();
          }
        },
        afterDraw: () => {
          if (disappeared.length) {
            playGlossDust(disappeared, { signal: scope.signal });
          }
        },
      });
      return true;
    } catch (error) {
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

  scope.cleanup(() => {
    cancelDismiss();
    hide();
    badge.remove();
    if (reader.quickDismissAnnotation === quickDismissAnnotation) {
      delete reader.quickDismissAnnotation;
    }
  });
}
