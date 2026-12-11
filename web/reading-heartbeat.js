import { api } from "./core.js";

/**
 * Start a reading session heartbeat for a document.
 * Tracks active visible reading time (pausing after 120s of inactivity)
 * and flushes accumulated seconds to POST /api/stats/heartbeat.
 */
export function startReadingHeartbeat(ctx, scope, docId) {
  if (!docId || !scope) return;
  let elapsed = 0;
  let last = performance.now();
  let activeAt = Date.now();

  const activity = () => {
    activeAt = Date.now();
  };
  scope.on(window, "pointerdown", activity);
  scope.on(window, "keydown", activity);
  scope.on(window, "scroll", activity, { passive: true });

  const sample = () => {
    const now = performance.now();
    if (!document.hidden && Date.now() - activeAt < 120000) {
      elapsed += Math.min(2, (now - last) / 1000);
    }
    last = now;
  };

  const flush = () => {
    sample();
    const seconds = Math.min(120, Math.floor(elapsed));
    if (seconds < 1) return;
    elapsed -= seconds;
    api("/stats/heartbeat", {
      method: "POST",
      body: { doc_id: docId, seconds },
      keepalive: true,
    }).catch((err) => {
      if (err?.name !== "AbortError") {
        console.error("Reading heartbeat failed", err);
      }
    });
  };

  scope.interval(sample, 1000);
  scope.interval(flush, 15000);
  scope.on(document, "visibilitychange", () => {
    flush();
    last = performance.now();
  });
  scope.cleanup(flush);
  scope.on(window, "pagehide", flush);
}
