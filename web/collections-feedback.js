// Shared usage-feedback commit, refresh, and atomic undo flow used by both
// the word card and inline quick-dismiss.

const inFlightAnchors = new Set();

export const feedbackAnchorKey = (docId, anchor) =>
  `${docId}:${anchor.block_id}:${anchor.start}:${anchor.end}`;

export const isFeedbackInFlight = (docId, anchor) =>
  Boolean(anchor && inFlightAnchors.has(feedbackAnchorKey(docId, anchor)));

export async function submitUsageFeedback({
  reader,
  store,
  controller,
  anchor,
  action,
  scopeId,
  note = "",
  detail = "",
  target = "",
  message = "",
  beforeDraw = null,
  afterDraw = null,
}) {
  const key = feedbackAnchorKey(reader.doc.id, anchor);
  if (inFlightAnchors.has(key)) return null;
  inFlightAnchors.add(key);
  try {
    const result = await store.write(
      "/usage-feedback",
      {
        doc_id: reader.doc.id,
        anchor,
        action,
        scope_id: scopeId,
        note,
        detail,
        target: target || anchor.quote,
      },
      "POST",
      { handledBy: controller },
    );
    if (reader.scope.signal.aborted) return result;
    controller.cancelPendingRefresh?.();

    const needsGloss = result.state.annotation_preference === "need";
    if (!reader.pages?.wordReflow?.eligible()) {
      reader.pages?.invalidatePaint?.();
    }
    reader.pages?.clearRanges?.();
    if (!reader.pages?.wordReflow?.eligible()) {
      reader.pages?.warmRanges?.();
    }

    if (needsGloss) {
      await controller.reload({ redraw: false });
      if (!reader.scope.signal.aborted) {
        await reader.refresh(undefined, { preserveLayout: true });
      }
    } else {
      await controller.reload({ redraw: true, beforeDraw });
      if (!reader.scope.signal.aborted) {
        afterDraw?.(result);
        if (reader.pages?.wordReflow?.eligible()) {
          reader.annotationRefreshPending = true;
          if (!reader.popElement) reader.emit("reading-uncovered");
        } else if (action === "auto" || action === "scope") {
          await reader.refresh(undefined, { preserveLayout: true });
        } else {
          void reader
            .refresh(undefined, { preserveLayout: true })
            .catch((error) => {
              if (!reader.scope.signal.aborted)
                reader.status(`辅助调整暂未更新：${error.message}`);
            });
        }
      }
    }

    if (!reader.scope.signal.aborted && message) {
      store.undo(result, message, {
        afterUndo: () => controller.lastSync,
      });
    }
    return result;
  } finally {
    inFlightAnchors.delete(key);
  }
}
