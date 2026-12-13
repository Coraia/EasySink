// Shared usage-feedback commit, refresh, and atomic undo flow used by both
// the word card and inline quick-dismiss.

import { api } from "./core.js";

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
    let updated = false;
    try {
      if (!reader.pages?.wordReflow?.eligible()) {
        reader.pages?.invalidatePaint?.();
      }
      reader.pages?.clearRanges?.();
      if (!reader.pages?.wordReflow?.eligible()) {
        reader.pages?.warmRanges?.();
      }
      const docPromise = api(`/documents/${reader.doc.id}?compact=true`, {
        signal: reader.scope.signal,
      }).then(
        (doc) => ({ doc }),
        (error) => ({ error }),
      );
      const [loaded, docResult] = await Promise.all([
        controller.reload({ redraw: false }),
        docPromise,
      ]);
      if (reader.scope.signal.aborted) return result;
      if (docResult.error) throw docResult.error;
      if (loaded) beforeDraw?.(docResult.doc);
      if (action === "auto") reader.pages?.wordReflow?.dispose();
      const refreshed = await reader.refresh(undefined, {
        nextDocument: docResult.doc,
        preserveLayout: true,
      });
      if (reader.scope.signal.aborted) return result;
      if (loaded && refreshed) afterDraw?.(result);
      updated = Boolean(loaded && refreshed);
    } catch (error) {
      if (!reader.scope.signal.aborted) console.error(error);
    }

    if (!reader.scope.signal.aborted && (!updated || message)) {
      store.undo(result, updated ? message : "已保存，当前页未更新", {
        error: !updated,
        afterUndo: () => controller.lastSync,
      });
    }
    return result;
  } finally {
    inFlightAnchors.delete(key);
  }
}
