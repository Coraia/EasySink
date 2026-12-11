import { startReadingHeartbeat } from "../reading-heartbeat.js";
import { renderStudyRecords } from "../study-records.js";

export function install(ctx) {
  const read = ctx.hook("read", (r) => {
    startReadingHeartbeat(ctx, r.scope, r.doc.id);
  });
  const route = ctx.route("stats", async (scope) => {
    await renderStudyRecords(ctx, scope);
  });
  return () => {
    read();
    route();
  };
}
