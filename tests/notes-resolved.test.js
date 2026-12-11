import test from "node:test";
import assert from "node:assert/strict";

// Minimal browser globals so notes-store.js can register its before-close listener in Node.
globalThis.window ??= { addEventListener() {} };
globalThis.localStorage ??= {
  getItem() { return null; },
  setItem() {},
  removeItem() {},
};

const { ReaderNotes } = await import("../web/plugins/notes.js");

function makeReader(blocks, { pdf = true } = {}) {
  const doc = {
    id: 118,
    version: "v-doc-118",
    title: "Systematic Theology",
    blocks,
    pdf: pdf ? { book_id: 12, source_sha256: "sha-berkhof" } : null,
  };
  return {
    doc,
    pdfAnchorBlock(anchor) {
      return doc.blocks.find((b) => b.id === anchor.block_id) || null;
    },
    pdfAnchorRange(block, anchor) {
      const idx = block.text.indexOf(anchor.quote);
      return idx >= 0 ? { start: idx, end: idx + anchor.quote.length } : null;
    },
  };
}

test("resolved() keeps cross-page PDF note segments when only footnotes intervene (#173)", () => {
  const b645 = {
    id: "pdf-p000645-b00004",
    type: "paragraph",
    text: "In the organic and vital sense He is",
    source: { page_number: 645, bbox: [72, 600, 500, 640], width: 612, height: 792 },
  };
  const fn645 = {
    id: "pdf-p000645-b00006",
    type: "footnote",
    text: "28 Scottish Theology and Theologians, p. 130.",
    source: { page_number: 645, bbox: [72, 680, 500, 710], width: 612, height: 792 },
  };
  const b646 = {
    id: "pdf-p000646-b00001",
    type: "paragraph",
    text: "the Head primarily, though not exclusively, of the Church.",
    source: { page_number: 646, bbox: [72, 72, 500, 112], width: 612, height: 792 },
  };

  const reader = makeReader([b645, fn645, b646]);
  const notes = new ReaderNotes(reader);

  const seg0 = {
    version: "v-doc-118",
    block_id: b645.id,
    start: 0,
    end: b645.text.length,
    quote: b645.text,
    kind: "text",
    pdf_source: { ...b645.source, book_id: 12, source_sha256: "sha-berkhof" },
  };
  const seg1 = {
    version: "v-doc-118",
    block_id: b646.id,
    start: 0,
    end: "the Head primarily, though not exclusively".length,
    quote: "the Head primarily, though not exclusively",
    kind: "text",
    pdf_source: { ...b646.source, book_id: 12, source_sha256: "sha-berkhof" },
  };
  const note = {
    id: 46,
    doc_id: 118,
    quote: `${seg0.quote}\n\n${seg1.quote}`,
    body: "Cross-page note skipping footnote",
    anchor: { ...seg0, quote: `${seg0.quote}\n\n${seg1.quote}`, segments: [seg0, seg1] },
  };

  const resolved = notes.resolved(note);
  assert.ok(resolved, "cross-page note spanning an intervening footnote must resolve");
  assert.equal(resolved.quote, `${seg0.quote}\n\n${seg1.quote}`);
  assert.deepEqual(
    resolved.segments.map((s) => [s.block_id, s.start, s.end, s.quote]),
    [
      [b645.id, 0, b645.text.length, seg0.quote],
      [b646.id, 0, seg1.end, seg1.quote],
    ],
  );
  assert.ok(
    !resolved.segments.some((s) => s.block_id === fn645.id),
    "intervening footnote block must never be included in resolved segments",
  );
});

test("resolved() still rejects discontinuous body blocks and out-of-order segments", () => {
  const b0 = { id: "b0", type: "paragraph", text: "First paragraph." };
  const b1 = { id: "b1", type: "paragraph", text: "Skipped body paragraph." };
  const b2 = { id: "b2", type: "paragraph", text: "Third paragraph." };

  const reader = makeReader([b0, b1, b2], { pdf: false });
  const notes = new ReaderNotes(reader);

  const discontinuous = {
    id: 1,
    doc_id: 118,
    quote: "First paragraph.\n\nThird paragraph.",
    anchor: {
      version: "v-doc-118",
      block_id: "b0",
      start: 0,
      end: b0.text.length,
      quote: "First paragraph.\n\nThird paragraph.",
      segments: [
        { block_id: "b0", start: 0, end: b0.text.length, quote: b0.text },
        { block_id: "b2", start: 0, end: b2.text.length, quote: b2.text },
      ],
    },
  };
  assert.equal(notes.resolved(discontinuous), null);

  const outOfOrder = {
    id: 2,
    doc_id: 118,
    quote: "Third paragraph.\n\nFirst paragraph.",
    anchor: {
      version: "v-doc-118",
      block_id: "b2",
      start: 0,
      end: b2.text.length,
      quote: "Third paragraph.\n\nFirst paragraph.",
      segments: [
        { block_id: "b2", start: 0, end: b2.text.length, quote: b2.text },
        { block_id: "b0", start: 0, end: b0.text.length, quote: b0.text },
      ],
    },
  };
  assert.equal(notes.resolved(outOfOrder), null);
});

test("resolved() allows multiple intervening non-body blocks but rejects footnote endpoints skipping blocks", () => {
  const b0 = { id: "b0", type: "paragraph", text: "Start body." };
  const fn1 = { id: "fn1", type: "footnote", text: "1 First footnote." };
  const fn2 = { id: "fn2", type: "paragraph", pdf_role: "footer", text: "Page 645" };
  const b1 = { id: "b1", type: "paragraph", text: "Continued body." };

  const reader = makeReader([b0, fn1, fn2, b1], { pdf: false });
  const notes = new ReaderNotes(reader);

  const multiSkip = {
    id: 3,
    doc_id: 118,
    quote: "Start body.\n\nContinued body.",
    anchor: {
      version: "v-doc-118",
      block_id: "b0",
      start: 0,
      end: b0.text.length,
      quote: "Start body.\n\nContinued body.",
      segments: [
        { block_id: "b0", start: 0, end: b0.text.length, quote: b0.text },
        { block_id: "b1", start: 0, end: b1.text.length, quote: b1.text },
      ],
    },
  };
  const resolved = notes.resolved(multiSkip);
  assert.ok(resolved);
  assert.deepEqual(resolved.segments.map((s) => s.block_id), ["b0", "b1"]);

  const footnoteEndpoint = {
    id: 4,
    doc_id: 118,
    quote: "1 First footnote.\n\nContinued body.",
    anchor: {
      version: "v-doc-118",
      block_id: "fn1",
      start: 0,
      end: fn1.text.length,
      quote: "1 First footnote.\n\nContinued body.",
      segments: [
        { block_id: "fn1", start: 0, end: fn1.text.length, quote: fn1.text },
        { block_id: "b1", start: 0, end: b1.text.length, quote: b1.text },
      ],
    },
  };
  assert.equal(notes.resolved(footnoteEndpoint), null);
});
