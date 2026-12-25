import { $, $$, local } from "./core.js";

const ORIGIN_KEY = "footnote-origin";

export function installReaderFootnotes(reader) {
  if (reader.doc.pdf) return;
  const back = document.createElement("button");
  back.type = "button";
  back.className = "pdf-footnote-return";
  back.hidden = true;
  ($(".reader-page-caption .caption-end") || $(".reader-page-caption"))?.prepend(back);

  const hideBack = () => {
    back.hidden = true;
    local.remove(ORIGIN_KEY);
  };
  const showBack = (origin) => {
    local.set(ORIGIN_KEY, origin);
    back.textContent = origin.marker ? `↩ 返回注号 ${origin.marker}` : "↩ 返回注号";
    back.hidden = false;
  };
  const flash = (blockId, start, isBack) => {
    $$("#article .pdf-footnote-flash").forEach((el) => el.classList.remove("pdf-footnote-flash"));
    const target = isBack
      ? $(`#article [data-block="${CSS.escape(blockId)}"] .pdf-footnote-ref[data-return-start="${start}"]`)
        || $(`#article [data-block="${CSS.escape(blockId)}"]`)
      : $(`#article [data-block="${CSS.escape(blockId)}"]`);
    if (!target) return;
    target.classList.add("pdf-footnote-flash");
    reader.scope.cleanup(() => target.classList.remove("pdf-footnote-flash"));
    setTimeout(() => target.classList.remove("pdf-footnote-flash"), 1600);
  };
  const jump = async (docId, blockId, start, { isBack = false } = {}) => {
    reader.closePop();
    if (docId && Number(docId) !== reader.doc.id) {
      local.set(`jump:${docId}`, { block_id: blockId, start, resume_position: false, footnote: true, footnote_back: isBack });
      reader.ctx.navigate(`#/read/${docId}`);
      return;
    }
    const anchor = reader.anchorFor(blockId, start, start);
    if (!anchor) return;
    await reader.restore(anchor, { mark: false });
    if (!reader.scope.signal.aborted) flash(blockId, start, isBack);
  };

  const bookKey = reader.doc.chapter ? `book:${reader.doc.chapter.book_id}` : `doc:${reader.doc.id}`;
  const origin = local.get(ORIGIN_KEY);
  if (origin?.blockId && origin.book_key === bookKey) showBack(origin);
  else if (origin?.blockId && origin.book_key && origin.book_key !== bookKey) local.remove(ORIGIN_KEY);
  reader.on("reader-ready", () => {
    const flashTarget = local.get("footnote-flash");
    if (!flashTarget || Number(flashTarget.doc_id) !== reader.doc.id) return;
    local.remove("footnote-flash");
    flash(flashTarget.block_id, flashTarget.start || 0, Boolean(flashTarget.isBack));
  });

  reader.scope.on(back, "click", () => {
    const saved = local.get(ORIGIN_KEY);
    hideBack();
    if (!saved?.blockId) return;
    void jump(saved.doc_id, saved.blockId, saved.start || 0, { isBack: true });
  });
  reader.scope.on($("#article"), "click", (event) => {
    const note = event.target.closest("[data-pdf-note-link]");
    if (!note || reader.selecting || reader.adjustingSelection || getSelection()?.toString().trim()) return;
    const start = Number(note.dataset.start) || 0;
    const targetId = note.dataset.pdfNoteLink;
    const docId = note.dataset.pdfNoteDoc || reader.doc.id;
    event.preventDefault();
    event.stopImmediatePropagation();
    const isBack = note.dataset.pdfNoteBack === "true";
    if (isBack) hideBack();
    else {
      const returnBlock = note.dataset.returnBlock || note.closest("[data-block]")?.dataset.block;
      if (returnBlock) {
        showBack({
          book_key: bookKey,
          doc_id: reader.doc.id,
          blockId: returnBlock,
          start: Number(note.dataset.returnStart || 0),
          marker: note.dataset.pdfNoteMarker || "",
        });
      }
    }
    void jump(docId, targetId, start, { isBack });
  }, { capture: true });
  reader.scope.cleanup(() => back.remove());
}
