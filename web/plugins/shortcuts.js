import { $, escapeEditing } from "../core.js";
export function install(ctx) {
  return ctx.hook("read", (r) =>
    r.scope.on(document, "keydown", (ev) => {
      if (r.aiSetupOpen || document.querySelector("dialog[open]")) return;
      if (
        (ev.metaKey || ev.ctrlKey) &&
        !ev.altKey &&
        !ev.shiftKey &&
        ev.key.toLowerCase() === "f"
      ) {
        ev.preventDefault();
        r.focus.close();
        $("#tool-search")?.click();
        return;
      }
      if (escapeEditing(ev)) return;
      if (ev.key === "Escape") {
        if (r.popElement) {
          r.closePop();
        } else if (r.selection) {
          r.clearSelection();
        } else if (r.panelId) {
          r.dismissPanel();
        } else if (r.focus.isOpen()) {
          r.focus.close(true);
        } else if (r.search) {
          r.search = "";
          r.pages.render();
        } else if (document.body.classList.contains("immersive")) {
          $("#tool-immersive")?.click();
        }
        return;
      }
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (ev.key.toLowerCase() === "f") {
        ev.preventDefault();
        if (r.focus.isOpen()) r.focus.close(true);
        else r.focus.open();
        return;
      }
      const tools = {
        "/": "search",
        n: "notes",
        b: "bookmarks",
      };
      const tool = tools[ev.key.toLowerCase()];
      if (tool) {
        ev.preventDefault();
        r.focus.close();
        $("#tool-" + tool)?.click();
      }
      if (ev.key === "[" || ev.key === "]") {
        ev.preventDefault();
        const levels = [0, 2, 4, 8],
          index = levels.indexOf(r.doc.density),
          next = Math.max(0, Math.min(3, index + (ev.key === "[" ? -1 : 1)));
        r.density(levels[next]);
      }
    }),
  );
}
