import { anchorSegments, combineSelection, sourceExcerpt, sameSelection } from "../source-selection.js";
import { isNonBodyBlock } from "../selection-range.js";
import { $, $$, e, api, local, date, toast, Scope, sourceTextNodes } from "../core.js";
import {
  flushHighlightRepaint,
  invalidateHighlightBlocks,
} from "../highlight-repaint.js";
import { noteStore, imageReference } from "./notes-store.js";
const pencil =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3h11l3 3v15H5zM8 8h8M8 12h8M8 16h5"/></svg>';
const inlineBadgeGlyph =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 2.5h6.5l2.5 2.5v8.5h-9zM5.5 6.5h5M5.5 9.2h5M5.5 11.8h3.2"/></svg>';
const NOTE_HOVER_LEAVE_MS = 140;
function imageExcerpt(note, attrs = "") {
  const image = imageReference(note);
  if (!image) return "";
  return `<button class="note-excerpt pdf-note-excerpt" ${attrs}>${image.asset_url ? `<img src="${e(image.asset_url)}" alt="保留的原图引用" loading="lazy">` : '<span class="pdf-note-missing">原图预览暂不可用</span>'}<span>${e(image.label)}</span></button>`;
}
export function imageAnchor(reader, block) {
  if (
    !reader.doc.pdf ||
    !Number.isInteger(block?.source?.page_number) ||
    !Array.isArray(block.source.bbox) ||
    block.source.bbox.length !== 4
  )
    return null;
  const anchor = reader.anchorFor(block.id, 0, block.text?.length || 1);
  if (!anchor) return null;
  const source = structuredClone(block.source);
  if (source.conversion_task_id == null) delete source.conversion_task_id;
  return {
    ...anchor,
    kind: "image",
    quote: "",
    pdf_source: {
      ...source,
      object_id: block.id,
      book_id: reader.doc.pdf.book_id,
      source_sha256: reader.doc.pdf.source_sha256 || "",
      asset_url: block.asset_url || block.source.asset_url || "",
      revision: reader.doc.pdf.revision || "",
    },
  };
}
export function install(ctx) {
  const entries = new Set();
  const word = ctx.hook("word", ({ reader, pop, anchor, scope }) => {
    const notes = reader.notesController;
    if (!notes || !notes.validOccurrenceAnchor(anchor) || scope.signal.aborted) return;
    const entryScope = new Scope(), section = document.createElement("section");
    section.className = "word-notes-entry";
    const preview = document.createElement("span");
    preview.className = "word-notes-preview";
    preview.hidden = true;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "text-button";
    section.append(preview, button);
    (pop.querySelector(":scope > header") || pop.firstElementChild)?.after(section);
    const dispose = () => entryScope.dispose();
    entries.add(dispose);
    scope.cleanup(dispose);
    entryScope.cleanup(() => { section.remove(); entries.delete(dispose); });
    const render = () => {
      const action = notes.getOccurrenceNoteAction(anchor);
      if (!action) return dispose();
      if (action.preview) {
        preview.hidden = false;
        preview.textContent = action.preview;
        preview.title = action.preview;
        section.classList.add("has-preview");
      } else {
        preview.hidden = true;
        preview.textContent = "";
        section.classList.remove("has-preview");
      }
      button.textContent = action.label;
      button.disabled = action.disabled;
      button.setAttribute("aria-label", action.label);
    };
    entryScope.on(reader.events, "notes-change", render);
    entryScope.on(reader.events, "draw", render);
    const openFromCard = () => {
      if (!scope.signal.aborted && !reader.scope.signal.aborted && reader.popScope === scope)
        notes.openOccurrenceNotes(anchor, pop.getBoundingClientRect());
    };
    entryScope.on(button, "click", openFromCard);
    entryScope.on(preview, "click", openFromCard);
    render();
  });
  const read = ctx.hook("read", async (reader) => {
    await new ReaderNotes(reader).mount();
  });
  const route = ctx.route("notes", async (scope) => {
    const notes = await api("/notes", { signal: scope.signal });
    if (scope.signal.aborted) return;
    ctx.root.innerHTML = `<div class="page"><div class="page-head"><div><div class="eyebrow">THOUGHTS WORTH KEEPING</div><h1>读过，也想过。</h1><p>${notes.length} 条笔记，留住阅读中的联想。</p></div>${ctx.enabled("export") ? '<a class="button" href="/api/export/notes.md" download>导出 Markdown ↗</a>' : ""}</div><input type="search" id="notes-search" placeholder="搜索笔记与原句…" aria-label="搜索笔记"><section id="notes-list" class="card gap"></section></div>`;
    const draw = () => {
      const q = $("#notes-search").value.toLowerCase();
      $("#notes-list").innerHTML =
        notes
          .filter((n) =>
            (n.body + n.quote + n.title + (imageReference(n)?.label || ""))
              .toLowerCase()
              .includes(q),
          )
          .map(
            (n) =>
              `<div class="list-item"><div class="row between"><span class="meta">${e(n.title)} · ${date(n.created_at)}</span><button class="text-button" data-delete-note="${n.id}" aria-label="删除笔记">删除</button></div>${imageReference(n) ? imageExcerpt(n, n.source_available === false ? 'disabled' : `data-jump-note="${n.id}"`) : n.quote ? `<blockquote>${e(sourceExcerpt(n.quote))}</blockquote>` : ""}<p class="body">${e(n.body)}</p>${n.source_available === false ? '<span class="muted">原文已移除，笔记与引用已保留</span>' : `<button class="text-button" data-jump-note="${n.id}">回到${imageReference(n) ? "原图" : "这段原文"} →</button>`}</div>`,
          )
          .join("") ||
        '<div class="empty">阅读时打开“笔记”，选中原文写下想法。</div>';
    };
    draw();
    scope.on($("#notes-search"), "input", draw);
    scope.on($("#notes-list"), "click", async (ev) => {
      const jump = ev.target.closest("[data-jump-note]"),
        del = ev.target.closest("[data-delete-note]");
      if (jump) {
        const n = notes.find((n) => n.id === +jump.dataset.jumpNote);
        ctx.jump(n.doc_id, n.anchor || { quote: n.quote });
      }
      if (del) {
        const n = notes.find((n) => n.id === +del.dataset.deleteNote);
        del.disabled = true;
        try {
          const removed = await noteStore.remove(n);
          if (scope.signal.aborted) return;
          notes.splice(notes.indexOf(n), 1);
          if (local.get(`note-draft:${n.doc_id}`)?.id === n.id)
            local.remove(`note-draft:${n.doc_id}`);
          draw();
          toast("笔记已删除", {
            label: "撤销",
            run: async () => {
              await noteStore.undo(removed);
              ctx.refresh();
            },
          });
        } catch (err) {
          toast(err.message, { error: true });
          del.disabled = false;
        }
      }
    });
  });
  return () => {
    word();
    for (const dispose of [...entries]) dispose();
    read();
    route();
  };
}

export class ReaderNotes {
  constructor(reader) {
    this.r = reader;
    this.notes = [];
    this.loaded = false;
    this.filter = "book";
    this.book = reader.doc.chapter?.book_id ?? reader.doc.pdf?.book_id;
    this.ids = this.book
      ? (reader.doc.chapters || []).map((c) => c.doc_id).concat(reader.doc.id)
      : [reader.doc.id];
    this.applied = new Map();
    this.blocks = new Map(reader.doc.blocks.map((b) => [b.id, b]));
    this.noteIndex = null;
    this.deleting = new Set();
    this.paintedBlocks = new Set();
    this.visibleNoteRects = [];
    this.activeNavNoteId = null;
    this.hoverHideTimer = 0;
  }
  async mount() {
    const r = this.r;
    r.notesController = this;
    r.tool("notes", "笔记", () => this.list());
    r.selectionAction("notes", "记一笔", () => {
      if (r.selection) this.fresh({ ...r.selection });
    });
    r.scope.cleanup(noteStore.subscribe((entry) => this.changed(entry)));
    r.on("draw", () => this.paint());
    let version = r.doc.version;
    r.on("pdf-prose", () => {
      if (r.doc.version === version) return;
      version = r.doc.version;
      this.reload().catch(error => {
        if (error.name !== "AbortError") r.status(error.message, { error: true });
      });
    });
    r.scope.on($("#article"), "click", (ev) => {
      const marker = ev.target.closest("[data-open-note-block]");
      if (marker) {
        ev.stopPropagation();
        this.preview(
          marker.dataset.openNoteBlock,
          marker.getBoundingClientRect(),
        );
      }
    });
    r.scope.on(document, "keydown", (ev) => {
      if (
        !ev.altKey ||
        ev.ctrlKey ||
        ev.metaKey ||
        ev.shiftKey ||
        (ev.key !== "ArrowUp" && ev.key !== "ArrowDown")
      )
        return;
      const target = ev.target;
      if (
        target?.closest?.("input, textarea, select, [contenteditable='true']") ||
        document.querySelector("dialog[open]")
      )
        return;
      if (!this.notes.length) return;
      ev.preventDefault();
      void this.stepNote(ev.key === "ArrowDown" ? 1 : -1);
    });
    this.setupHoverAction();
    r.scope.cleanup(() => {
      CSS.highlights?.delete("reader-notes");
      this.paintedBlocks.clear();
      flushHighlightRepaint();
      this.lineLayer?.remove();
      this.lineLayer = null;
      this.badgeLayer?.remove();
      this.badgeLayer = null;
      this.hoverPill?.remove();
      this.hoverPill = null;
      clearTimeout(this.hoverHideTimer);
      if (r.notesController === this) delete r.notesController;
    });
    await this.reload();
    if (r.scope.signal.aborted) return;
    noteStore.migrate(r.doc.id, this.notes);
    // Clean up legacy note-return keys now handled by #reading-return.
    local.remove("note-return");
    local.remove(this.book != null ? `note-return:book:${this.book}` : `note-return:document:${r.doc.id}`);
    this.badge();
  }
  async reload() {
    this.notes = await api(
      this.book
        ? `/notes?book_id=${this.book}`
        : `/notes?doc_id=${this.r.doc.id}`,
      { signal: this.r.scope.signal },
    );
    if (!this.r.scope.signal.aborted) {
      this.loaded = true;
      this.noteIndex = null;
      this.paint();
      this.badge();
    }
  }
  drafts() {
    return noteStore.drafts(this.ids);
  }
  badge() {
    this.r.emit("notes-change");
    const button = $("#tool-notes");
    if (!button || this.r.scope.signal.aborted) return;
    $(".note-count", button)?.remove();
    const drafts = this.drafts().length;
    const label = `笔记 · ${this.notes.length} 条${drafts ? ` · ${drafts} 条草稿` : ""}`;
    button.setAttribute("aria-label", label);
    button.title = label;
    if (this.notes.length || drafts)
      button.insertAdjacentHTML(
        "beforeend",
        `<span class="note-count ${drafts ? "has-draft" : ""}" aria-hidden="true">${this.notes.length || "·"}</span>`,
      );
  }
  changed(entry) {
    if (this.r.scope.signal.aborted) return;
    if (
      entry?.saved &&
      this.ids.includes(entry.doc_id) &&
      this.applied.get(entry.client_id) !== entry.savedBody
    ) {
      this.applied.set(entry.client_id, entry.savedBody);
      const i = this.notes.findIndex((n) => n.id === entry.id);
      const saved = { ...(i >= 0 ? this.notes[i] : {}), ...entry.saved };
      if (entry.doc_id === this.r.doc.id) saved.title = this.r.doc.title;
      if (i >= 0) this.notes[i] = saved;
      else this.notes.push(saved);
      this.noteIndex = null;
      this.paint();
      this.r.pages?.invalidatePaint();
    }
    this.badge();
    if (this.editor === entry) this.saveState(entry);
    if (this.r.panelId === "notes" && !this.editor) this.drawList();
  }
  validOccurrenceAnchor(anchor) {
    if (!anchor || anchor.kind === "image" || anchor.version !== this.r.doc.version) return false;
    const parts = anchorSegments(anchor);
    return parts.length > 0 && parts.every(part => {
      const block = this.r.doc.blocks.find(b => b.id === part.block_id);
      return block && Number.isInteger(part.start) && Number.isInteger(part.end) &&
        part.start >= 0 && part.end > part.start && part.end <= block.text.length &&
        typeof part.quote === "string" && block.text.slice(part.start, part.end) === part.quote;
    }) && anchor.quote === parts.map(part => part.quote).join("\n\n");
  }
  occurrenceNotes(anchor) {
    if (!this.validOccurrenceAnchor(anchor)) return { notes: [], drafts: [] };
    const selected = anchorSegments(anchor);
    const matches = note => String(note.doc_id) === String(this.r.doc.id) &&
      this.validOccurrenceAnchor(note.anchor) &&
      (note.quote === note.anchor.quote || note.quote === note.anchor.quote.trim()) &&
      anchorSegments(note.anchor).some(part => selected.some(target =>
        part.block_id === target.block_id && part.start < target.end && part.end > target.start));
    return { notes: this.notes.filter(matches), drafts: this.drafts().filter(matches) };
  }
  getOccurrenceNoteAction(anchor) {
    if (!this.validOccurrenceAnchor(anchor) || this.r.scope.signal.aborted) return null;
    const { notes, drafts } = this.occurrenceNotes(anchor);
    const firstBody = notes[0]?.body?.replace(/\s+/g, " ").trim() || "";
    return {
      count: notes.length,
      draftCount: drafts.length,
      disabled: !this.loaded,
      preview: firstBody,
      label: !this.loaded
        ? "笔记载入中…"
        : notes.length
          ? notes.length > 1
            ? `查看/编辑 (${notes.length})`
            : "查看/编辑"
          : drafts.length
            ? "继续笔记"
            : "记一笔",
    };
  }
  openOccurrenceNotes(value, originRect = null) {
    if (this.r.scope.signal.aborted || !this.loaded || !this.validOccurrenceAnchor(value)) return;
    // The notes action owns this copy before closePop disposes the word scope.
    const anchor = structuredClone(value), found = this.occurrenceNotes(anchor);
    this.r.closePop();
    if (!found.notes.length && found.drafts.length === 1) {
      this.edit(found.drafts[0], originRect ? "source" : "occurrence");
      return;
    }
    if (!found.notes.length && !found.drafts.length) {
      if (!sameSelection(this.occurrenceFresh?.anchor, anchor)) this.occurrenceFresh = {
        doc_id: this.r.doc.id, book_id: this.book, anchor, quote: anchor.quote,
        client_id: crypto.randomUUID(), body: "",
      };
      this.edit(this.occurrenceFresh, originRect ? "source" : "occurrence");
      return;
    }
    this.r.panel("note-occurrence", "本处笔记", '<div data-occurrence-notes></div>', (el, scope) => {
      const place = originRect ? this.floating(scope, originRect) : () => {};
      const draw = () => {
        const { notes, drafts } = this.occurrenceNotes(anchor);
        $("[data-occurrence-notes]", el).innerHTML = notes.map(note => this.card(note)).join("") +
          drafts.map(draft => `<div class="note-draft-row"><span class="meta">未保存草稿</span><button class="text-button" data-note-resume="${e(draft.client_id)}">继续笔记</button></div>`).join("") +
          '<button class="text-button" data-note-add>＋ 再记一笔</button>';
        place();
      };
      draw();
      scope.on(this.r.events, "notes-change", draw);
      scope.on(el, "click", event => {
        this.cardAction(event, originRect ? "source" : "occurrence");
        const resume = event.target.closest("[data-note-resume]");
        if (resume) {
          const draft = this.occurrenceNotes(anchor).drafts.find(d => d.client_id === resume.dataset.noteResume);
          if (draft) this.edit(draft, originRect ? "source" : "occurrence");
        }
        if (event.target.closest("[data-note-add]") && this.validOccurrenceAnchor(anchor))
          this.fresh(anchor, originRect ? "source" : "occurrence");
      });
    });
  }
  resolveQuoteRange(block, start, end, quote) {
    if (!block || !quote) return null;
    const slice = block.text.slice(start, end);
    if (slice === quote) return { start, end };
    const lead = slice.length - slice.trimStart().length;
    const trimmedStart = start + lead;
    const trimmedEnd = trimmedStart + quote.length;
    if (
      slice.trim() === quote &&
      block.text.slice(trimmedStart, trimmedEnd) === quote
    )
      return { start: trimmedStart, end: trimmedEnd };
    return null;
  }
  resolved(n) {
    if (n.doc_id !== this.r.doc.id) return null;
    if (n.anchor?.segments?.length) {
      const parts = n.anchor.segments.map(part => this.resolved({ ...n, quote: part.quote,
        anchor: { ...n.anchor, ...part, segments: [] } }));
      if (parts.some(part => !part)) {
        if (this.r.doc.pdf && n.quote) {
          return this.resolved({
            ...n,
            anchor: { ...n.anchor, ...n.anchor.segments[0], quote: n.quote, segments: [] },
          });
        }
        return null;
      }
      const blocks = this.r.doc.blocks;
      const indexes = parts.map(part => blocks.findIndex(b => b.id === part.block_id));
      const contiguous = (prev, curr) => {
        if (curr === prev || curr === prev + 1) return true;
        if (curr < prev) return false;
        if (isNonBodyBlock(blocks[prev]) || isNonBodyBlock(blocks[curr])) return false;
        for (let j = prev + 1; j < curr; j++) {
          if (!isNonBodyBlock(blocks[j])) return false;
        }
        return true;
      };
      if (indexes.some((index, i) => index < 0 || (i && !contiguous(indexes[i - 1], index))))
        return null;
      if (new Set(indexes).size === 1) {
        return {
          ...n.anchor,
          block_id: parts[0].block_id,
          version: this.r.doc.version,
          start: Math.min(...parts.map(part => part.start)),
          end: Math.max(...parts.map(part => part.end)),
          quote: n.quote,
          segments: [],
        };
      }
      return combineSelection(parts, { ...n.anchor, version: this.r.doc.version });
    }
    const image = imageReference(n);
    if (image) {
      // Asset URLs include a conversion task ID. Reprocessing the same original
      // must not detach a note from an unchanged, uniquely identified crop.
      const completeFrame = image.coordinate_space === "rotated_crop_top_left" &&
        Number.isInteger(image.page_number) && image.page_number > 0 &&
        Number.isFinite(image.width) && image.width > 0 &&
        Number.isFinite(image.height) && image.height > 0 &&
        [0, 90, 180, 270].includes(image.rotation) &&
        Array.isArray(image.crop_box) && image.crop_box.length === 4 &&
        image.crop_box.every(Number.isFinite);
      if (image.source_sha256 && completeFrame) {
        if (image.source_sha256 !== this.r.doc.pdf?.source_sha256 ||
            (image.book_id != null && String(image.book_id) !== String(this.r.doc.pdf?.book_id)) ||
            !Array.isArray(image.bbox) || image.bbox.length !== 4 ||
            !image.bbox.every(Number.isFinite)) return null;
        const matches = this.r.doc.blocks.filter(block => block.asset_url &&
          block.source?.page_number === image.page_number &&
          Array.isArray(block.source.bbox) && block.source.bbox.length === 4 &&
          image.bbox.every((value, i) => value === block.source.bbox[i]) &&
          ["coordinate_space", "width", "height", "rotation"].every(key =>
            image[key] === block.source[key]) &&
          JSON.stringify(image.crop_box) === JSON.stringify(block.source.crop_box));
        if (matches.length !== 1) return null;
        const block = matches[0];
        return { ...n.anchor, block_id: block.id, version: this.r.doc.version,
          start: 0, end: block.text?.length || 1 };
      }
      const block = this.r.doc.blocks.find((b) => b.id === n.anchor.block_id);
      if (!block?.source) return null;
      if (
        image.source_sha256 &&
        image.source_sha256 !== this.r.doc.pdf?.source_sha256
      )
        return null;
      if (image.asset_url) {
        const currentURL = imageReference({
          anchor: {
            kind: "image",
            pdf_source: {
              ...block.source,
              book_id: this.r.doc.pdf?.book_id,
              asset_url: block.asset_url,
            },
          },
        })?.asset_url;
        if (currentURL !== image.asset_url) return null;
      } else if (n.anchor.version !== this.r.doc.version) return null;
      if (
        block.source.page_number !== image.page_number ||
        JSON.stringify(block.source.bbox) !== JSON.stringify(image.bbox)
      )
        return null;
      return { ...n.anchor, start: 0, end: block.text?.length || 1 };
    }
    if (!n.quote) return null;
    if (this.r.doc.pdf) {
      const block = this.r.pdfAnchorBlock?.({
        ...n.anchor,
        quote: n.anchor?.quote || n.quote,
      });
      if (!block) return null;
      const start = n.anchor?.start || 0,
        end = n.anchor?.end || start + n.quote.length;
      const range =
        (block.id === n.anchor?.block_id &&
          this.resolveQuoteRange(block, start, end, n.quote)) ||
        this.r.pdfAnchorRange?.(block, { ...n.anchor, quote: n.quote });
      if (!range) return null;
      return {
        ...n.anchor,
        block_id: block.id,
        version: this.r.doc.version,
        ...range,
        quote: n.quote,
      };
    }
    let block = this.r.doc.blocks.find((b) => b.id === n.anchor?.block_id);
    let start = n.anchor?.start || 0,
      end = n.anchor?.end || start + n.quote.length;
    const exact = this.resolveQuoteRange(block, start, end, n.quote);
    if (exact) {
      start = exact.start;
      end = exact.end;
    } else {
      block = this.r.doc.blocks.find((b) => b.text.includes(n.quote));
      if (!block) return null;
      start = block.text.indexOf(n.quote);
      end = start + n.quote.length;
    }
    return { ...n.anchor, block_id: block.id, start, end, quote: n.quote };
  }
  paint() {
    if (this.r.scope.signal.aborted) return;
    $$("#article .note-marker").forEach((el) => el.remove());
    $$("#article .source-unit.has-note").forEach((el) =>
      el.classList.remove("has-note"),
    );
    $$("#article .pdf-object.has-note").forEach((el) =>
      el.classList.remove("has-note"),
    );
    if (this.indexVersion !== this.r.doc.version) {
      this.indexVersion = this.r.doc.version;
      this.noteIndex = null;
      this.blocks = new Map(this.r.doc.blocks.map((b) => [b.id, b]));
    }
    if (!this.noteIndex) {
      this.noteIndex = new Map();
      for (const note of this.notes) {
        const anchor = this.resolved(note);
        if (!anchor) continue;
        for (const part of anchorSegments(anchor)) {
          if (!this.noteIndex.has(part.block_id)) this.noteIndex.set(part.block_id, []);
          this.noteIndex.get(part.block_id).push({ ...part, noteId: note.id });
        }
      }
    }
    const byBlock = this.noteIndex,
      ranges = [],
      nextBlocks = new Set();
    const leafNoteRanges = new Map();
    $$("#article [data-block]").forEach((el) => {
      const anchors = (byBlock.get(el.dataset.block) || []).filter(
        (a) => a.start < +el.dataset.end && a.end > +el.dataset.start,
      );
      if (!anchors.length) return;
      const leaf = el.closest(".page-leaf") || el;
      const marker = document.createElement("button"),
        count = byBlock.get(el.dataset.block).length;
      marker.className = "note-marker";
      marker.dataset.openNoteBlock = el.dataset.block;
      marker.setAttribute("aria-label", `查看这段的${count}条笔记`);
      marker.title = marker.getAttribute("aria-label");
      marker.innerHTML = pencil + (count > 1 ? `<span>${count}</span>` : "");
      (el.closest(".source-row") || el).append(marker);
      if (anchors.some((a) => a.kind === "image")) {
        el.classList.add("has-note");
        return;
      }
      for (const { node, start: offset, end } of sourceTextNodes(el)) {
        for (const a of anchors)
          if (offset < a.end && end > a.start) {
            const range = document.createRange();
            range.setStart(node, Math.max(0, a.start - offset));
            range.setEnd(
              node,
              Math.min(node.textContent.length, a.end - offset),
            );
            ranges.push(range);
            nextBlocks.add(el);
            if (a.noteId != null) {
              if (!leafNoteRanges.has(leaf)) leafNoteRanges.set(leaf, new Map());
              const perLeaf = leafNoteRanges.get(leaf);
              if (!perLeaf.has(a.noteId))
                perLeaf.set(a.noteId, { noteId: a.noteId, blockId: el.dataset.block, ranges: [] });
              const entry = perLeaf.get(a.noteId);
              entry.blockId = el.dataset.block;
              entry.ranges.push(range);
            }
            node.parentElement
              .closest(".source-unit")
              ?.classList.add("has-note");
          }
      }
    });
    if (CSS.highlights && globalThis.Highlight) {
      CSS.highlights.set("reader-notes", new Highlight(...ranges));
      const affected = new Set([...this.paintedBlocks, ...nextBlocks]);
      if (affected.size) invalidateHighlightBlocks(affected);
      this.paintedBlocks = nextBlocks;
    }
    this.paintLines(ranges);
    this.paintInlineBadges(leafNoteRanges);
  }

  paintInlineBadges(leafNoteRanges) {
    if (!this.badgeLayer) {
      this.badgeLayer = document.createElement("div");
      this.badgeLayer.className = "note-badge-layer";
      document.body.append(this.badgeLayer);
      this.r.scope.on(this.badgeLayer, "click", (ev) => {
        const badge = ev.target.closest("[data-note-badge-ids]");
        if (!badge) return;
        ev.stopPropagation();
        const ids = badge.dataset.noteBadgeIds
          .split(",")
          .map(Number)
          .filter(Boolean);
        this.hideHoverPill();
        this.previewNotes(ids, badge.dataset.noteBadgeBlock, badge.getBoundingClientRect());
      });
    }
    this.badgeLayer.replaceChildren();
    this.visibleNoteRects = [];
    this.hideHoverPill();
    const scrollX = window.scrollX,
      scrollY = window.scrollY;
    const clusters = [];
    for (const [leaf, perLeaf] of leafNoteRanges.entries()) {
      const leafRect = leaf.getBoundingClientRect();
      for (const { noteId, blockId, ranges } of perLeaf.values()) {
        const rects = [];
        for (const range of ranges) {
          for (const rect of range.getClientRects()) {
            if (rect.width > 0.5 && rect.height > 0.5) rects.push(rect);
          }
        }
        if (!rects.length) continue;
        this.visibleNoteRects.push({ noteId, blockId, rects });
        let last = rects[0];
        for (const rect of rects) {
          if (rect.bottom > last.bottom + 2 || (Math.abs(rect.bottom - last.bottom) <= 2 && rect.right > last.right)) {
            last = rect;
          }
        }
        const x = Math.min(leafRect.right - 6, last.right + 2);
        const y = last.top - 1;
        const existing = clusters.find(
          (c) => c.leaf === leaf && Math.abs(c.x - x) < 16 && Math.abs(c.y - y) < 12,
        );
        if (existing) {
          if (!existing.noteIds.includes(noteId)) existing.noteIds.push(noteId);
          existing.x = Math.max(existing.x, x);
        } else {
          clusters.push({ leaf, x, y, blockId, noteIds: [noteId] });
        }
      }
    }
    for (const cluster of clusters) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "note-inline-badge";
      button.dataset.noteBadgeIds = cluster.noteIds.join(",");
      button.dataset.noteBadgeBlock = cluster.blockId;
      const count = cluster.noteIds.length;
      const firstNote = this.notes.find((n) => n.id === cluster.noteIds[0]);
      const snippet = firstNote?.body?.replace(/\s+/g, " ").trim().slice(0, 28) || "";
      button.setAttribute(
        "aria-label",
        count > 1 ? `查看此处 ${count} 条笔记` : `查看笔记：${snippet || "原句笔记"}`,
      );
      button.title = snippet ? `${snippet}${count > 1 ? ` 等 ${count} 条` : ""}` : "查看笔记";
      button.innerHTML =
        inlineBadgeGlyph +
        (count > 1 ? `<span class="note-inline-badge-count">${count}</span>` : "");
      button.style.left = `${cluster.x + scrollX}px`;
      button.style.top = `${cluster.y + scrollY}px`;
      this.badgeLayer.append(button);
    }
  }

  canHoverNote() {
    return (
      !this.r.scope.signal.aborted &&
      !this.r.popElement &&
      !this.r.panelId &&
      !this.r.focus?.isOpen() &&
      !this.r.pages?.animating &&
      !this.r.selecting &&
      !document.querySelector("dialog[open]") &&
      !window.getSelection()?.toString()
    );
  }

  hideHoverPill() {
    clearTimeout(this.hoverHideTimer);
    this.hoverHideTimer = 0;
    if (this.hoverPill) {
      this.hoverPill.hidden = true;
      delete this.hoverPill.dataset.noteIds;
      delete this.hoverPill.dataset.blockId;
    }
  }

  scheduleHideHoverPill() {
    if (!this.hoverPill || this.hoverPill.hidden || this.hoverHideTimer) return;
    this.hoverHideTimer = setTimeout(() => this.hideHoverPill(), NOTE_HOVER_LEAVE_MS);
  }

  setupHoverAction() {
    const article = $("#article");
    if (!article) return;
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "note-hover-pill";
    pill.dataset.noteHoverOpen = "";
    pill.hidden = true;
    document.body.append(pill);
    this.hoverPill = pill;

    this.r.scope.on(pill, "pointerenter", () => {
      clearTimeout(this.hoverHideTimer);
      this.hoverHideTimer = 0;
    });
    this.r.scope.on(pill, "pointerleave", () => this.scheduleHideHoverPill());
    this.r.scope.on(pill, "click", (ev) => {
      ev.stopPropagation();
      const ids = (pill.dataset.noteIds || "")
        .split(",")
        .map(Number)
        .filter(Boolean);
      const blockId = pill.dataset.blockId || "";
      const rect = pill.getBoundingClientRect();
      this.hideHoverPill();
      if (ids.length) this.previewNotes(ids, blockId, rect);
    });

    this.r.scope.on(article, "pointermove", (ev) => {
      if (ev.pointerType && ev.pointerType !== "mouse" && ev.pointerType !== "pen") return;
      if (!this.canHoverNote() || !this.visibleNoteRects.length) {
        this.hideHoverPill();
        return;
      }
      const x = ev.clientX,
        y = ev.clientY;
      const hits = [];
      let anchorRect = null;
      let blockId = "";
      for (const entry of this.visibleNoteRects) {
        const matched = entry.rects.find(
          (r) => x >= r.left - 3 && x <= r.right + 3 && y >= r.top - 3 && y <= r.bottom + 4,
        );
        if (matched) {
          if (!hits.includes(entry.noteId)) hits.push(entry.noteId);
          if (!anchorRect) {
            anchorRect = matched;
            blockId = entry.blockId;
          }
        }
      }
      if (!hits.length) {
        this.scheduleHideHoverPill();
        return;
      }
      clearTimeout(this.hoverHideTimer);
      this.hoverHideTimer = 0;
      const key = hits.join(",");
      if (!pill.hidden && pill.dataset.noteIds === key) return;
      const first = this.notes.find((n) => n.id === hits[0]);
      const snippet = first?.body?.replace(/\s+/g, " ").trim().slice(0, 14) || "查看笔记";
      pill.dataset.noteIds = key;
      pill.dataset.blockId = blockId;
      pill.textContent = hits.length > 1 ? `笔记 (${hits.length}) · ${snippet}` : `笔记 · ${snippet}`;
      pill.setAttribute("aria-label", `打开笔记：${snippet}`);
      pill.hidden = false;
      const pillW = pill.offsetWidth || 120;
      const left = Math.max(
        8,
        Math.min(window.innerWidth - pillW - 8, anchorRect.left + window.scrollX),
      );
      const aboveTop = anchorRect.top - 30;
      const top =
        aboveTop >= 68
          ? aboveTop + window.scrollY
          : Math.min(window.innerHeight - 32, anchorRect.bottom + 4) + window.scrollY;
      pill.style.left = `${left}px`;
      pill.style.top = `${top}px`;
    });
    this.r.scope.on(article, "pointerleave", () => this.scheduleHideHoverPill());
    this.r.scope.on(article, "pointerdown", () => this.hideHoverPill());
  }

  // Note underlines are drawn as absolutely positioned line fragments computed
  // from the ranges' client rects, not via ::highlight() text-decoration:
  // WebKit decorates each highlight fragment from its own inline box, which
  // renders word fragments and whitespace fragments at different vertical
  // positions and with different dash patterns on the same line (#182).
  // Geometry is deterministic and identical across engines.
  paintLines(ranges) {
    if (!this.lineLayer) {
      this.lineLayer = document.createElement("div");
      this.lineLayer.className = "note-lines";
      this.lineLayer.setAttribute("aria-hidden", "true");
      document.body.append(this.lineLayer);
    }
    this.lineLayer.replaceChildren();
    // Merge adjacent fragments sharing a line into continuous segments.
    const rows = new Map();
    for (const range of ranges) {
      for (const rect of range.getClientRects()) {
        if (!rect.width) continue;
        const key = Math.round(rect.top / 4);
        let row = rows.get(key);
        if (!row) rows.set(key, (row = { top: rect.top, bottom: rect.bottom, segments: [] }));
        row.top = Math.min(row.top, rect.top);
        row.bottom = Math.max(row.bottom, rect.bottom);
        row.segments.push([rect.left, rect.right]);
      }
    }
    const scrollX = window.scrollX, scrollY = window.scrollY;
    for (const row of rows.values()) {
      row.segments.sort((a, b) => a[0] - b[0]);
      const merged = [];
      for (const [left, right] of row.segments) {
        const last = merged.at(-1);
        // Whitespace fragments sit exactly adjacent to word fragments; a few
        // px of slack also bridges letter-spacing gaps without joining lines
        // that are genuinely separate notes.
        if (last && left - last[1] < 8) last[1] = Math.max(last[1], right);
        else merged.push([left, right]);
      }
      const y = row.bottom + scrollY + 3;
      for (const [left, right] of merged) {
        const line = document.createElement("i");
        line.className = "note-line";
        line.style.left = left + scrollX + "px";
        line.style.top = y + "px";
        line.style.width = right - left + "px";
        this.lineLayer.append(line);
      }
    }
  }
  location(n) {
    if (imageReference(n)) return imageReference(n).label;
    if (!n.quote) return this.book ? "全书随记" : "篇章随记";
    const block = this.r.doc.blocks.find((b) => b.id === n.anchor?.block_id);
    const heading =
      block &&
      this.r.doc.blocks
        .slice(0, this.r.doc.blocks.indexOf(block) + 1)
        .filter((b) => b.type === "heading")
        .at(-1);
    return n.chapter_title || heading?.text || n.title || this.r.doc.title;
  }
  card(n) {
    return `<article class="reader-note-item" data-note-id="${n.id}">${imageReference(n) ? imageExcerpt(n, `data-note-jump="${n.id}" title="回到原图"`) : n.quote ? `<button class="note-excerpt" data-note-jump="${n.id}" title="回到这段原文">${e(sourceExcerpt(n.quote))}</button>` : ""}<p class="note-thought">${e(n.body)}</p><div class="note-item-actions"><span class="meta">${e(this.location(n))}${this.r.doc.pdf && n.doc_id === this.r.doc.id && n.anchor && !this.resolved(n) ? " · 旧引用保留" : ""}</span><button class="text-button" data-note-edit="${n.id}">编辑</button><button class="icon-button" data-note-more="${n.id}" aria-label="笔记更多操作" aria-expanded="false">⋯</button></div><div data-note-delete-zone="${n.id}" hidden><button class="text-button note-danger" data-note-delete="${n.id}">删除笔记</button></div></article>`;
  }
  notePdfPage(note) {
    const fromAnchor = note.anchor?.pdf_source?.page_number;
    if (Number.isInteger(fromAnchor) && fromAnchor > 0) return fromAnchor;
    const range = this.r.doc.pdf?.ranges?.find((entry) => String(entry.doc_id) === String(note.doc_id));
    return range?.start_page ?? null;
  }
  currentPdfWindow() {
    const pdf = this.r.doc.pdf;
    if (!pdf) return null;
    const currentBlock = this.r.doc.blocks.find((b) => b.id === this.r.position()?.block_id);
    const curPage =
      currentBlock?.source?.page_number ?? currentBlock?.source_page ?? pdf.start_page ?? 1;
    const outline = Array.isArray(pdf.outline)
      ? pdf.outline
          .map((item) => ({
            title: item.title || "",
            start: Number(item.page_number ?? item.start_page ?? 0),
            end: Number(item.end_page ?? 0),
          }))
          .filter((item) => item.start > 0)
          .sort((a, b) => a.start - b.start)
      : [];
    if (outline.length) {
      let matchedIdx = -1;
      for (let i = 0; i < outline.length; i++) {
        if (outline[i].start <= curPage) matchedIdx = i;
      }
      if (matchedIdx >= 0) {
        const current = outline[matchedIdx];
        const nextStart = outline[matchedIdx + 1]?.start;
        const end = current.end > 0 ? current.end : nextStart ? nextStart - 1 : pdf.page_count || Infinity;
        return { start: current.start, end: Math.max(current.start, end), title: current.title };
      }
    }
    return {
      start: Math.max(1, (pdf.start_page || curPage) - 8),
      end: Math.min(pdf.page_count || Infinity, (pdf.end_page || curPage) + 8),
      title: "",
    };
  }
  currentChapter(n) {
    if (!n.quote && !imageReference(n)) return false;
    if (this.r.doc.pdf) {
      if (n.doc_id === this.r.doc.id) return true;
      const page = this.notePdfPage(n);
      const win = this.currentPdfWindow();
      return Boolean(win && page != null && page >= win.start && page <= win.end);
    }
    if (n.doc_id !== this.r.doc.id) return false;
    if (this.book) return true;
    const hasHeadings = this.r.doc.blocks.some((b) => b.type === "heading");
    if (!hasHeadings) return true;
    const chapterAt = (anchor) => {
      const i = this.r.doc.blocks.findIndex((b) => b.id === anchor?.block_id);
      return this.r.doc.blocks
        .slice(0, i + 1)
        .filter((b) => b.type === "heading")
        .at(-1)?.id;
    };
    return chapterAt(this.resolved(n)) === chapterAt(this.r.position());
  }
  orderedNotes(list = this.notes) {
    const blockIndex = (n) => {
      if (n.doc_id !== this.r.doc.id) return 0;
      const idx = this.r.doc.blocks.findIndex((b) => b.id === n.anchor?.block_id);
      return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
    };
    return [...list].sort(
      (a, b) =>
        (this.notePdfPage(a) ?? a.chapter_idx ?? 0) -
          (this.notePdfPage(b) ?? b.chapter_idx ?? 0) ||
        (a.chapter_idx || 0) - (b.chapter_idx || 0) ||
        blockIndex(a) - blockIndex(b) ||
        (a.anchor?.start || 0) - (b.anchor?.start || 0) ||
        a.id - b.id,
    );
  }
  async stepNote(direction) {
    const ordered = this.orderedNotes(
      this.filter === "chapter" ? this.notes.filter((n) => this.currentChapter(n)) : this.notes,
    );
    if (!ordered.length) return;
    const visibleIds = new Set(this.visibleNoteRects.map((entry) => entry.noteId));
    let nextIndex = -1;
    const currentIdx =
      this.activeNavNoteId != null && visibleIds.has(this.activeNavNoteId)
        ? ordered.findIndex((n) => n.id === this.activeNavNoteId)
        : -1;
    if (currentIdx >= 0) {
      nextIndex = (currentIdx + direction + ordered.length) % ordered.length;
    } else {
      const visibleIndices = [];
      for (let i = 0; i < ordered.length; i++) {
        if (visibleIds.has(ordered[i].id)) visibleIndices.push(i);
      }
      if (visibleIndices.length) {
        nextIndex =
          direction > 0
            ? (visibleIndices[visibleIndices.length - 1] + 1) % ordered.length
            : (visibleIndices[0] - 1 + ordered.length) % ordered.length;
      } else {
        const pos = this.r.position();
        const curBlockIdx = this.r.doc.blocks.findIndex((b) => b.id === pos?.block_id);
        const curStart = pos?.start || 0;
        const curChapterIdx = this.r.doc.chapter?.idx || 0;
        const compareToCur = (n) => {
          const cDiff = (n.chapter_idx ?? curChapterIdx) - curChapterIdx;
          if (cDiff !== 0) return cDiff;
          if (n.doc_id !== this.r.doc.id) return n.doc_id - this.r.doc.id;
          const bIdx = this.r.doc.blocks.findIndex((b) => b.id === n.anchor?.block_id);
          if (bIdx !== curBlockIdx) return bIdx - curBlockIdx;
          return (n.anchor?.start || 0) - curStart;
        };
        if (direction > 0) {
          nextIndex = ordered.findIndex((n) => compareToCur(n) > 0);
          if (nextIndex < 0) nextIndex = 0;
        } else {
          for (let i = ordered.length - 1; i >= 0; i--) {
            if (compareToCur(ordered[i]) < 0) {
              nextIndex = i;
              break;
            }
          }
          if (nextIndex < 0) nextIndex = ordered.length - 1;
        }
      }
    }
    const target = ordered[nextIndex];
    this.activeNavNoteId = target.id;
    await this.jump(target);
    if (this.r.panelId === "notes") this.drawList();
  }
  drawList(force = false) {
    if (this.r.scope.signal.aborted) return;
    const el = $("#notes-content");
    if (!el || this.r.panelId !== "notes") return;
    const expanded = $$("[data-note-delete-zone]", el)
      .filter((v) => !v.hidden)
      .map((v) => v.dataset.noteDeleteZone);
    // Don't move a user's open delete target when a background draft completes.
    if (expanded.length && !force) return;
    const ordered = this.orderedNotes(this.notes);
    const currentNotes = ordered.filter((n) => this.currentChapter(n));
    const otherNotes = ordered.filter((n) => !this.currentChapter(n));
    const pdfWin = this.r.doc.pdf ? this.currentPdfWindow() : null;
    const currentLabel = pdfWin?.title ? `当前章 · ${pdfWin.title}` : "当前章";
    const renderListBody = () => {
      if (this.filter === "chapter") {
        return (
          currentNotes.map((n) => this.card(n)).join("") ||
          '<div class="empty">当前章还没有笔记。<br>选中原文，记下你的想法。</div>'
        );
      }
      if (!ordered.length) {
        return '<div class="empty">还没有笔记。<br>选中原文，记下你的想法。</div>';
      }
      const sections = [];
      sections.push(
        `<section class="notes-group notes-group-current" data-notes-group="current"><div class="notes-group-head"><span>${e(currentLabel)}</span><span>${currentNotes.length}</span></div>${
          currentNotes.length
            ? currentNotes.map((n) => this.card(n)).join("")
            : '<p class="muted notes-group-empty">当前章暂无笔记</p>'
        }</section>`,
      );
      if (otherNotes.length) {
        const bySection = new Map();
        for (const note of otherNotes) {
          const label = this.location(note);
          if (!bySection.has(label)) bySection.set(label, []);
          bySection.get(label).push(note);
        }
        const openAttr = currentNotes.length === 0 ? " open" : "";
        const otherHtml = [...bySection.entries()]
          .map(
            ([label, list]) =>
              `<div class="notes-other-subhead">${e(label)} · ${list.length}</div>${list.map((n) => this.card(n)).join("")}`,
          )
          .join("");
        sections.push(
          `<details class="notes-group notes-group-other" data-notes-group="other"${openAttr}><summary class="notes-group-head"><span>其余章节</span><span>${otherNotes.length}</span></summary>${otherHtml}</details>`,
        );
      }
      return sections.join("");
    };
    const navDisabled = ordered.length ? "" : " disabled";
    el.innerHTML = `<div class="notes-list-controls"><button class="text-button" data-note-filter="book" aria-pressed="${this.filter === "book"}">${this.book || this.r.doc.blocks.some((b) => b.type === "heading") ? "这本书" : "本篇"}</button><button class="text-button" data-note-filter="chapter" aria-pressed="${this.filter === "chapter"}">当前章</button><span class="notes-nav-group"><button type="button" class="text-button" data-note-nav="prev" title="上一条笔记 (Alt+↑)" aria-label="上一条笔记"${navDisabled}>↑ 上一条</button><button type="button" class="text-button" data-note-nav="next" title="下一条笔记 (Alt+↓)" aria-label="下一条笔记"${navDisabled}>↓ 下一条</button></span><button class="text-button" data-note-journal>＋ 写随记</button></div>${this.drafts()
      .map(
        (d) =>
          `<div class="note-draft-row"><span class="meta">未保存草稿 · ${e(this.location(d))}</span><button class="text-button" data-note-resume="${e(d.client_id)}">继续</button><button class="text-button" data-note-discard="${e(d.client_id)}">丢弃</button></div>`,
      )
      .join(
        "",
      )}${renderListBody()}<p class="muted note-list-help">点原句回到原文，Alt+↑/↓ 切换上/下一条笔记。</p>`;
    if (this.activeTab !== "collections") {
      const heading = $("#tool-panel .panel-header h2");
      if (heading) heading.textContent = `阅读笔记 · ${this.notes.length}`;
    }
    for (const id of expanded) {
      const zone = $(`[data-note-delete-zone="${id}"]`, el);
      if (zone) {
        zone.hidden = false;
        $(`[data-note-more="${id}"]`, el).setAttribute("aria-expanded", "true");
      }
    }
    for (const id of this.deleting) {
      const b = $(`[data-note-delete="${id}"]`, el);
      if (b) b.disabled = true;
    }
  }
  list(initialTab = "notes") {
    const collectionsTab = this.r.mountCollectionsTab;
    const hasTabs = Boolean(collectionsTab);
    const startTab = hasTabs && initialTab === "collections" ? "collections" : "notes";
    this.activeTab = startTab;
    return this.r.panel(
      "notes",
      startTab === "collections" ? collectionsTab.title : "阅读笔记",
      `${hasTabs ? `<div class="panel-tabs" role="tablist" aria-label="笔记与收藏"><button type="button" role="tab" data-notes-tab="notes" aria-selected="${startTab === "notes"}">笔记</button><button type="button" role="tab" data-notes-tab="collections" aria-selected="${startTab === "collections"}">收藏</button></div>` : ""}<div id="notes-content" data-notes-pane="notes"${startTab === "collections" ? " hidden" : ""}></div>${hasTabs ? `<div id="notes-collections-content" data-notes-pane="collections"${startTab === "collections" ? "" : " hidden"}></div>` : ""}`,
      (el, scope) => {
        let collectionsMounted = false;
        const switchTab = (tab) => {
          this.activeTab = tab;
          const notesPane = $("#notes-content", el);
          const colPane = $("#notes-collections-content", el);
          if (notesPane) notesPane.hidden = tab !== "notes";
          if (colPane) colPane.hidden = tab !== "collections";
          el.querySelectorAll("[data-notes-tab]").forEach((btn) => {
            btn.setAttribute("aria-selected", String(btn.dataset.notesTab === tab));
          });
          const heading = $("#tool-panel .panel-header h2");
          if (tab === "collections" && collectionsTab && colPane) {
            if (heading) heading.textContent = collectionsTab.title;
            if (!collectionsMounted) {
              collectionsMounted = true;
              collectionsTab.mount(colPane, scope);
            }
          } else {
            this.drawList();
          }
        };
        if (startTab === "collections") switchTab("collections");
        else this.drawList();
        scope.on(el, "click", (ev) => {
          const tabBtn = ev.target.closest("[data-notes-tab]");
          if (tabBtn) {
            switchTab(tabBtn.dataset.notesTab);
            return;
          }
          if (this.activeTab === "collections") return;
          this.cardAction(ev, "list");
          const b = ev.target.closest("button");
          if (!b) return;
          if (b.dataset.noteFilter) {
            this.filter = b.dataset.noteFilter;
            this.drawList();
          }
          if (b.dataset.noteNav) {
            void this.stepNote(b.dataset.noteNav === "next" ? 1 : -1);
          }
          if (b.hasAttribute("data-note-journal")) this.fresh(null, "list");
          if (b.dataset.noteResume) {
            const d = this.drafts().find(
              (d) => d.client_id === b.dataset.noteResume,
            );
            if (d) this.edit(d, "list");
          }
          if (b.dataset.noteDiscard) {
            const d = this.drafts().find(
              (d) => d.client_id === b.dataset.noteDiscard,
            );
            if (d)
              noteStore.discard(d).then(() => {
                this.drawList();
                this.badge();
              });
          }
        });
      },
    );
  }
  sourceRect(anchor) {
    const ranges = this.r.selectedTextRanges || [];
    if (this.r.selection?.block_id === anchor?.block_id && ranges.length)
      return ranges.at(-1).range.getBoundingClientRect();
    return $$("#article [data-block]")
      .find(
        (el) =>
          el.dataset.block === anchor?.block_id &&
          anchor.start < +el.dataset.end &&
          anchor.end > +el.dataset.start,
      )
      ?.getBoundingClientRect();
  }
  floating(scope, rect) {
    const panel = $("#tool-panel");
    panel.classList.add("note-floating");
    const place = () => {
      const safe = this.r.focus.isOpen() ? 76 : 12,
        box = panel.getBoundingClientRect();
      let top = (rect?.bottom || 64) + 10;
      if (top + box.height > innerHeight - safe)
        top = Math.max(
          safe,
          (rect?.top || innerHeight - safe) - box.height - 10,
        );
      panel.style.left =
        Math.max(
          12,
          Math.min(
            rect?.left || (innerWidth - box.width) / 2,
            innerWidth - box.width - 12,
          ),
        ) + "px";
      panel.style.top =
        Math.max(safe, Math.min(top, innerHeight - safe - box.height)) + "px";
    };
    place();
    scope.on(window, "resize", place);
    scope.cleanup(() => {
      panel.classList.remove("note-floating");
      panel.style.left = "";
      panel.style.top = "";
    });
    return place;
  }
  preview(block_id, rect) {
    const notes = this.notes.filter(
      (n) => anchorSegments(this.resolved(n)).some(part => part.block_id === block_id),
    );
    this.previewNotes(notes.map((n) => n.id), block_id, rect);
  }
  previewNotes(noteIds, block_id, rect) {
    const idSet = new Set(noteIds);
    const notes = this.notes.filter((n) => idSet.has(n.id));
    if (!notes.length) return;
    this.activeNavNoteId = notes[0].id;
    this.r.panel(
      "note-preview",
      notes.length > 1 ? `此处笔记 · ${notes.length}` : "此处笔记",
      notes.map((n) => this.card(n)).join("") +
        '<button class="text-button" data-note-add>＋ 再记一笔</button>',
      (el, scope) => {
        this.floating(scope, rect);
        scope.on(el, "click", (ev) => {
          this.cardAction(ev, "source");
          if (ev.target.closest("[data-note-add]")) {
            const b = this.r.doc.blocks.find((b) => b.id === block_id);
            if (!b) return;
            if (
              imageReference({
                anchor: {
                  kind:
                    b.source &&
                    ["image", "image_fallback", "formula", "table"].includes(
                      b.type,
                    )
                      ? "image"
                      : "text",
                  pdf_source: b.source,
                },
              })
            ) {
              this.addImage(b);
              return;
            }
            this.fresh(
              this.r.anchorFor(block_id, 0, Math.min(b.text.length, 10000)),
            );
          }
        });
      },
    );
  }
  fresh(anchor, origin = "source") {
    this.edit(
      {
        doc_id: this.r.doc.id,
        book_id: this.book,
        quote: anchor?.quote || "",
        anchor,
        client_id: crypto.randomUUID(),
        body: "",
      },
      origin,
    );
  }
  addImage(block) {
    const anchor = imageAnchor(this.r, block);
    if (!anchor) {
      toast("这张图的来源暂不可用，原图引用未创建。", { error: true });
      return;
    }
    this.fresh(anchor);
  }
  edit(note, origin) {
    if (note.id != null) this.activeNavNoteId = note.id;
    if (origin === "source" && note.anchor && note.anchor.kind !== "image")
      this.r.choose(this.resolved(note) || note.anchor);
    const rect = origin === "source" ? this.sourceRect(note.anchor) : null,
      entry = noteStore.entry(note);
    if (this.drafts().some((d) => d.client_id === entry.client_id)) {
      if (entry.state === "idle") entry.state = "draft";
      entry.durable = true;
    }
    if (origin === "source") this.r.focus.close();
    if (this.r.panelId === "notes") this.r.closePanel();
    this.r.panel(
      "notes",
      note.id
        ? "编辑笔记"
        : note.quote || imageReference(note)
          ? "记一笔"
          : "写随记",
      `${origin === "list" ? '<button class="text-button" id="note-back">← 返回笔记列表</button>' : ""}<span class="meta">${e(this.location(note))}</span>${imageReference(entry) ? imageExcerpt(entry, 'id="note-quote" aria-expanded="false" title="展开原图引用"') : entry.quote ? `<button class="note-excerpt note-editor-quote" id="note-quote" aria-expanded="false" title="展开引用">${e(sourceExcerpt(entry.quote))}</button>` : ""}<label for="note-body">我的想法</label><textarea id="note-body" rows="3" placeholder="写下此刻的想法…">${e(entry.body)}</textarea><div class="note-editor-footer"><span id="note-state" class="save-state" role="status"></span><button id="note-retry" class="text-button" hidden>重试</button><button id="note-done">完成</button></div>`,
      (el, scope) => {
        this.editor = entry;
        const panel = $("#tool-panel");
        panel.classList.add("note-editor");
        const place =
          origin === "source" ? this.floating(scope, rect) : () => {};
        const textarea = $("#note-body", el);
        const fit = () => {
          textarea.style.height = "auto";
          textarea.style.height =
            Math.min(220, Math.max(90, textarea.scrollHeight)) + "px";
          place();
        };
        scope.on(textarea, "input", () => {
          noteStore.change(entry, textarea.value);
          fit();
        });
        scope.on($("#note-quote", el), "click", (ev) => {
          const b = ev.currentTarget;
          b.classList.toggle("expanded");
          b.setAttribute(
            "aria-expanded",
            String(b.classList.contains("expanded")),
          );
          place();
        });
        const finish = () => this.r.dismissPanel();
        scope.on($("#note-done", el), "click", finish);
        scope.on($("#note-back", el), "click", finish);
        scope.on($("#note-retry", el), "click", () => {
          entry.state = "saving";
          this.saveState(entry);
          noteStore.save(entry);
        });
        scope.on(window, "pagehide", () => noteStore.save(entry));
        scope.on(window, "online", () => noteStore.save(entry));
        scope.cleanup(() => {
          this.editor = null;
          panel.classList.remove("note-editor");
          noteStore.finish(entry);
        });
        this.saveState(entry);
        fit();
        textarea.focus({ preventScroll: true });
      },
      { onClose: origin === "list" ? () => this.list() : undefined },
    );
  }
  saveState(entry) {
    const state = $("#note-state");
    if (!state) return;
    const text = {
      idle: entry.id ? "已保存 · 修改后自动保存" : "写下想法后自动保存",
      draft: "未保存草稿 · 可继续编辑",
      saving: "保存中…",
      saved: "已保存到本机 ✓",
      empty: entry.id ? "内容为空，原笔记保留" : "写下想法后自动保存",
      failed: entry.durable ? "保存失败 · 草稿已保留" : "保存失败 · 请复制内容",
    };
    state.textContent = text[entry.state];
    state.title = entry.error || "";
    state.classList.toggle("note-danger", entry.state === "failed");
    $("#note-retry").hidden = !["failed", "draft"].includes(entry.state);
  }
  cardAction(ev, origin) {
    const b = ev.target.closest("button");
    if (!b) return;
    const id = +(
        b.dataset.noteJump ||
        b.dataset.noteEdit ||
        b.dataset.noteDelete ||
        b.dataset.noteMore
      ),
      n = this.notes.find((n) => n.id === id);
    if (b.dataset.noteMore) {
      const zone = $(
        `[data-note-delete-zone="${id}"]`,
        b.closest(".reader-note-item"),
      );
      zone.hidden = !zone.hidden;
      b.setAttribute("aria-expanded", String(!zone.hidden));
      if (zone.hidden) this.drawList();
    }
    if (b.dataset.noteJump && n) this.jump(n);
    if (b.dataset.noteEdit && n) this.edit(n, origin);
    if (b.dataset.noteDelete && n) this.remove(n, b);
  }
  async remove(note, button) {
    if (this.deleting.has(String(note.id))) return;
    this.deleting.add(String(note.id));
    button.disabled = true;
    try {
      const removed = await noteStore.remove(note);
      if (this.r.scope.signal.aborted) return;
      this.notes = this.notes.filter((n) => n.id !== note.id);
      this.noteIndex = null;
      this.paint();
      this.badge();
      this.r.pages.invalidatePaint();
      if (this.r.panelId === "notes") this.drawList(true);
      else this.r.closePanel();
      toast("笔记已删除", {
        label: "撤销",
        run: async () => {
          await noteStore.undo(removed);
          if (!this.r.scope.signal.aborted) {
            await this.reload();
            this.drawList();
            this.r.pages.invalidatePaint();
          }
        },
      });
    } catch (err) {
      toast(err.message, { error: true });
      button.disabled = false;
    } finally {
      this.deleting.delete(String(note.id));
      this.drawList();
    }
  }
  async jump(note) {
    if (!this.ids.some(id => String(id) === String(note.doc_id))) return;
    this.activeNavNoteId = note.id;
    if (
      note.doc_id === this.r.doc.id &&
      this.r.doc.pdf &&
      note.anchor?.pdf_source &&
      !this.resolved(note)
    ) {
      if (this.r.pdfTools?.openOriginal)
        this.r.pdfTools.openOriginal(note.anchor.pdf_source);
      else toast("旧引用已保留，当前结果无法可靠对应；请核对原版。");
      return;
    }
    const anchor = this.resolved(note) || note.anchor || { quote: note.quote };
    this.r.recordJumpReturn?.("回到刚才", { preserveExisting: true });
    this.r.focus.close();
    this.r.selection = null;
    if (note.doc_id !== this.r.doc.id) this.r.ctx.jump(note.doc_id, anchor);
    else await this.r.restore(anchor);
  }
}
