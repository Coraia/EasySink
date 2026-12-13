import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import {
  goPage,
  pageCount,
  read,
  readerDefaults,
  requireDigitalPdf,
  tools,
} from "./reader-helpers.js";

async function notePaintState(page) {
  return page.evaluate(() => ({
    markers: document.querySelectorAll("#article .note-marker").length,
    hasNoteUnits: document.querySelectorAll("#article .source-unit.has-note")
      .length,
    ranges: CSS.highlights?.get("reader-notes")?.size || 0,
    slices: [...document.querySelectorAll("#article [data-block]")].map(
      (el) => [el.dataset.block, +el.dataset.start, +el.dataset.end],
    ),
  }));
}

async function selectSubrangeInVisibleBlock(page, startOffset, endOffset) {
  const { start, end } = await page.evaluate(
    ({ startOffset, endOffset }) => {
      const nonSource =
        ".gloss,.annotation-gloss-space,.bookmark-marker,.note-marker";
      const block = document.querySelector("#article [data-block]");
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      let node,
        offset = +block.dataset.start;
      const pointAt = (target, atEnd) => {
        const range = document.createRange();
        const pos = target - offset;
        range.setStart(node, atEnd ? Math.max(0, pos - 1) : pos);
        range.setEnd(node, atEnd ? pos : Math.min(node.length, pos + 1));
        const box = range.getBoundingClientRect();
        return {
          x: atEnd ? box.right - 0.5 : box.left + 0.5,
          y: box.top + box.height / 2,
        };
      };
      let start, end;
      while ((node = walker.nextNode())) {
        if (node.parentElement.closest(nonSource)) continue;
        const next = offset + node.length;
        if (!start && next > startOffset) start = pointAt(startOffset, false);
        if (next >= endOffset) {
          end = pointAt(endOffset, true);
          break;
        }
        offset = next;
      }
      return { start, end };
    },
    { startOffset, endOffset },
  );
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 16 });
  await page.mouse.up();
  await expect(page.locator("#reading-selection")).toBeVisible();
}

async function importLongParagraphPdf(request) {
  await requireDigitalPdf(request);
  const buffer = execFileSync(".venv/bin/python", [
    "-c",
    "import sys; sys.path.insert(0, 'tests'); from pdf_prose_fixture import pdf_fixture; sys.stdout.buffer.write(pdf_fixture('long-paragraph'))",
  ]);
  const response = await request.post("/api/pdf/imports", {
    multipart: {
      engine: "digital",
      file: {
        name: "long-paragraph.pdf",
        mimeType: "application/pdf",
        buffer,
      },
    },
  });
  expect(response.ok()).toBeTruthy();
  const { book_id } = await response.json();
  const book = async () =>
    (await request.get(`/api/pdf/books/${book_id}`)).json();
  await expect.poll(async () => (await book()).pdf.ready_pages).toBe(1);
  return book();
}

test.beforeEach(async ({ page, request }) => {
  await readerDefaults(page);
  await page.setViewportSize({ width: 920, height: 620 });
  await request.patch("/api/profile", { data: { density: 0 } });
  await request.patch("/api/plugins/notes", { data: { enabled: true } });
});

test("saving a note with trailing space paints markers, highlights, and has-note on text documents", async ({
  page,
  request,
}) => {
  const text =
    "The union of the Logos with human nature remained unbroken throughout the entire discourse of the chapter.";
  const created = await (
    await request.post("/api/documents", {
      data: { title: "Text notes", text },
    })
  ).json();

  await read(page, created.id);
  const quote = "union of the Logos ";
  const start = text.indexOf(quote);
  await selectSubrangeInVisibleBlock(page, start, start + quote.length);
  await page.locator('[data-selection-action="notes"]').click();
  await page.locator("#note-body").fill("Exact text note");
  await page.locator("#note-done").click();

  await expect
    .poll(async () => (await notePaintState(page)).markers)
    .toBe(1);
  const painted = await notePaintState(page);
  expect(painted.hasNoteUnits).toBeGreaterThan(0);
  expect(painted.ranges).toBeGreaterThan(0);

  const saved = await (
    await request.get(`/api/notes?doc_id=${created.id}`)
  ).json();
  expect(saved).toHaveLength(1);
  expect(saved[0].quote).toBe(quote);
  expect(
    created.blocks[0].text.slice(saved[0].anchor.start, saved[0].anchor.end),
  ).toBe(saved[0].quote);

  await page.reload();
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  await expect
    .poll(async () => (await notePaintState(page)).markers)
    .toBe(1);
  const reloaded = await notePaintState(page);
  expect(reloaded.hasNoteUnits).toBeGreaterThan(0);
  expect(reloaded.ranges).toBeGreaterThan(0);
});

test("PDF notes paint markers immediately across long-paragraph slices and recover legacy stripped quotes", async ({
  page,
  request,
}) => {
  const book = await importLongParagraphPdf(request);
  const docId = book.pdf.reading_doc_id;
  const doc = await (await request.get(`/api/documents/${docId}`)).json();
  const longBlock = doc.blocks.reduce((a, b) =>
    a.text.length >= b.text.length ? a : b,
  );
  expect(longBlock.text.length).toBeGreaterThan(1500);

  await read(page, docId);
  const totalPages = await pageCount(page);
  expect(totalPages).toBeGreaterThanOrEqual(3);

  // Verify the long paragraph slices cover the entire block contiguously.
  const slicesByPage = [];
  for (let p = 0; p < totalPages; p++) {
    await goPage(page, p);
    const { slices } = await notePaintState(page);
    slicesByPage.push(slices.filter(([id]) => id === longBlock.id));
  }
  const allBlockSlices = slicesByPage.flat();
  expect(allBlockSlices.length).toBeGreaterThanOrEqual(3);
  expect(allBlockSlices[0][1]).toBe(0);
  for (let i = 1; i < allBlockSlices.length; i++) {
    expect(allBlockSlices[i][1]).toBe(allBlockSlices[i - 1][2]);
  }
  expect(allBlockSlices.at(-1)[2]).toBe(longBlock.text.length);

  // Jump to the middle screen (page 1) and save a note whose selection ends with a trailing space.
  await goPage(page, 1);
  const [, sliceStart, sliceEnd] = slicesByPage[1][0];
  const sliceText = longBlock.text.slice(sliceStart, sliceEnd);
  const targetMatch = sliceText.match(/union of the Logos /);
  expect(targetMatch).toBeTruthy();
  const selStart = sliceStart + targetMatch.index;
  const selEnd = selStart + targetMatch[0].length;

  await selectSubrangeInVisibleBlock(page, selStart, selEnd);
  await page.locator('[data-selection-action="notes"]').click();
  await page.locator("#note-body").fill("PDF middle-slice note");
  await page.locator("#note-done").click();

  // Immediately visible on the current screen without turning pages or reloading.
  await expect
    .poll(async () => (await notePaintState(page)).markers)
    .toBe(1);
  const immediate = await notePaintState(page);
  expect(immediate.hasNoteUnits).toBeGreaterThan(0);
  expect(immediate.ranges).toBeGreaterThan(0);

  const savedNotes = await (
    await request.get(`/api/notes?doc_id=${docId}`)
  ).json();
  expect(savedNotes).toHaveLength(1);
  expect(savedNotes[0].quote).toBe(longBlock.text.slice(selStart, selEnd));

  // Also save a note spanning across the page 1 -> page 2 slice boundary,
  // with a legacy stripped quote (1 char shorter than anchor end - start).
  const crossStart = sliceEnd - 45;
  const crossEnd = Math.min(longBlock.text.length, sliceEnd + 65);
  const rawCrossQuote = longBlock.text.slice(crossStart, crossEnd);
  const paddedEnd = rawCrossQuote.endsWith(" ")
    ? crossEnd
    : longBlock.text.indexOf(" ", crossEnd) + 1;
  const paddedSlice = longBlock.text.slice(crossStart, paddedEnd);
  expect(paddedSlice.endsWith(" ")).toBe(true);
  const legacyStrippedQuote = paddedSlice.trim();
  expect(legacyStrippedQuote.length).toBeLessThan(paddedSlice.length);

  const legacyResp = await request.post("/api/notes", {
    data: {
      doc_id: docId,
      quote: legacyStrippedQuote,
      body: "Cross-slice legacy stripped note",
      anchor: {
        version: doc.version,
        block_id: longBlock.id,
        start: crossStart,
        end: paddedEnd,
        quote: paddedSlice,
        kind: "text",
        pdf_source: {
          ...longBlock.source,
          book_id: doc.pdf.book_id,
          source_sha256: doc.pdf.source_sha256,
        },
      },
    },
  });
  expect(legacyResp.ok()).toBeTruthy();

  // Reload and verify markers & highlights appear on BOTH page 1 and page 2.
  await page.reload();
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  await goPage(page, 1);
  await expect
    .poll(async () => (await notePaintState(page)).markers)
    .toBe(1);
  const page1 = await notePaintState(page);
  expect(page1.hasNoteUnits).toBeGreaterThan(0);
  expect(page1.ranges).toBeGreaterThan(0);

  await goPage(page, 2);
  await expect
    .poll(async () => (await notePaintState(page)).markers)
    .toBe(1);
  const page2 = await notePaintState(page);
  expect(page2.hasNoteUnits).toBeGreaterThan(0);
  expect(page2.ranges).toBeGreaterThan(0);
});

test("notes on re-projected merged PDF blocks jump to converted reading text instead of opening original PDF", async ({
  page,
  request,
}) => {
  const book = await importLongParagraphPdf(request);
  const docId = book.pdf.reading_doc_id;
  const doc = await (await request.get(`/api/documents/${docId}`)).json();
  const block = doc.blocks[0];
  const words = block.text.split(/\s+/).filter(Boolean);
  const phrase = words.slice(2, 6).join(" ");
  const normalizedQuote = words.slice(2, 4).join(" ") + "\n" + words.slice(4, 6).join(" ");
  const [x0, y0, x1, y1] = block.source.bbox;
  const oldSubBox = [x0, y0, x1, y0 + (y1 - y0) * 0.45];

  const created = await request.post("/api/notes", {
    data: {
      doc_id: docId,
      quote: phrase,
      body: "Re-projected merged block note",
      anchor: {
        version: "legacy-pdf-version-before-merge",
        block_id: "pdf-old-unmerged-block",
        start: Math.max(0, block.text.indexOf(phrase) - 10),
        end: Math.max(0, block.text.indexOf(phrase) - 10) + normalizedQuote.length,
        quote: normalizedQuote,
        kind: "text",
        pdf_source: {
          ...block.source,
          bbox: oldSubBox,
          book_id: doc.pdf.book_id,
          source_sha256: doc.pdf.source_sha256,
        },
      },
    },
  });
  expect(created.ok()).toBeTruthy();

  await page.goto("/#/notes");
  await page.locator("[data-notes-book]", { hasText: "Re-projected merged block note" }).click();
  const item = page.getByRole("article").filter({
    hasText: "Re-projected merged block note",
  });
  await expect(item).toBeVisible();
  await item.getByRole("button", { name: "回原文 →" }).click();

  await expect(page).toHaveURL(new RegExp(`/read/${docId}$`));
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  await expect(page.locator("dialog.pdf-original-dialog")).toHaveCount(0);
  await expect
    .poll(async () => (await notePaintState(page)).markers)
    .toBe(1);
  const painted = await notePaintState(page);
  expect(painted.hasNoteUnits).toBeGreaterThan(0);

  await tools(page, "notes");
  const noteCard = page.locator(".reader-note-item", {
    hasText: "Re-projected merged block note",
  });
  await expect(noteCard).toBeVisible();
  await expect(noteCard).not.toContainText("旧引用保留");
  await noteCard.locator("[data-note-jump]").click();
  await expect(page.locator("dialog.pdf-original-dialog")).toHaveCount(0);
  await expect(page.locator("#article")).toContainText(phrase);
});

async function importCrossPagePdf(request) {
  await requireDigitalPdf(request);
  const buffer = execFileSync(".venv/bin/python", [
    "-c",
    "import sys; sys.path.insert(0, 'tests'); from pdf_prose_fixture import pdf_fixture; sys.stdout.buffer.write(pdf_fixture('cross-page-selection'))",
  ]);
  const response = await request.post("/api/pdf/imports", {
    multipart: {
      engine: "digital",
      file: {
        name: "cross-page-selection.pdf",
        mimeType: "application/pdf",
        buffer,
      },
    },
  });
  expect(response.ok()).toBeTruthy();
  const { book_id } = await response.json();
  const book = async () =>
    (await request.get(`/api/pdf/books/${book_id}`)).json();
  await expect.poll(async () => (await book()).pdf.ready_pages).toBe(3);
  return book();
}

async function wordPoint(page, locator, atEnd = false) {
  return locator.evaluate((node, end) => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const text = walker.nextNode();
    const range = document.createRange();
    range.setStart(text, end ? text.length - 1 : 0);
    range.setEnd(text, end ? text.length : 1);
    const box = range.getBoundingClientRect();
    return {
      x: end ? box.right - 0.5 : box.left + 0.5,
      y: box.top + box.height / 2,
    };
  }, atEnd);
}

test("cross-page PDF note spanning an intervening footnote paints markers and highlights on body blocks only (#173)", async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem("wr2:page-layout", JSON.stringify("double"));
  });
  await page.setViewportSize({ width: 1280, height: 650 });

  const book = await importCrossPagePdf(request);
  const docId = book.pdf.reading_doc_id;
  await read(page, docId);
  await expect(page.locator("#article")).toHaveAttribute("data-layout", "double");

  const leaves = page.locator("#article > .page-leaf");
  await expect(leaves).toHaveCount(2);
  await expect(page.locator("#article .footnote").first()).toContainText("Inst. Bk. II");

  const startWord = leaves.nth(0).locator('p:not(.footnote) [data-word="continues"]').last();
  const endWord = leaves.nth(1).locator('p:not(.footnote) [data-word="precision"]').first();
  await expect(startWord).toBeVisible();
  await expect(endWord).toBeVisible();

  const start = await wordPoint(page, startWord, false);
  const end = await wordPoint(page, endWord, true);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 20 });
  await page.mouse.up();
  await expect(page.locator("#reading-selection")).toBeVisible();

  await page.locator('[data-selection-action="notes"]').click();
  await page.locator("#note-body").fill("Cross-page note over skipped footnote");
  await page.locator("#note-done").click();
  await expect(page.locator("#tool-panel")).toBeHidden();

  const inspectCrossPagePaint = async () =>
    page.evaluate(() => {
      const footnoteBlocks = [...document.querySelectorAll("#article .footnote")];
      const footnoteIds = new Set(footnoteBlocks.map((el) => el.dataset.block));
      const markerBlocks = [...document.querySelectorAll("#article .note-marker")].map(
        (el) => el.dataset.openNoteBlock,
      );
      const paintedText = [...(CSS.highlights?.get("reader-notes") || [])]
        .map((r) => r.toString())
        .join(" ");
      const footnoteHasNote = footnoteBlocks.some((el) =>
        Boolean(el.querySelector(".source-unit.has-note")),
      );
      return {
        markerCount: markerBlocks.length,
        markerHitsFootnote: markerBlocks.some((id) => footnoteIds.has(id)),
        hasNoteUnits: document.querySelectorAll("#article .source-unit.has-note").length,
        footnoteHasNote,
        paintedText,
      };
    });

  await expect
    .poll(async () => (await inspectCrossPagePaint()).markerCount)
    .toBe(2);
  const immediate = await inspectCrossPagePaint();
  expect(immediate.markerHitsFootnote).toBe(false);
  expect(immediate.footnoteHasNote).toBe(false);
  expect(immediate.hasNoteUnits).toBeGreaterThan(0);
  expect(immediate.paintedText).toContain("continues");
  expect(immediate.paintedText).toContain("precision");
  expect(immediate.paintedText).not.toContain("Inst. Bk. II");

  // #182: note underline is a geometric overlay, not text-decoration.
  // Fragments on the same visual row must share one y within a pixel, and
  // their merged horizontal coverage must have no interior gap wider than
  // the inter-word slack paintLines() bridges.
  const lines = await page.evaluate(() =>
    [...document.querySelectorAll(".note-line")].map((el) => ({
      top: parseFloat(el.style.top),
      left: parseFloat(el.style.left),
      width: parseFloat(el.style.width),
    })),
  );
  expect(lines.length).toBeGreaterThan(0);
  const rows = new Map();
  for (const line of lines) {
    const key = Math.round(line.top);
    rows.set(key, [...(rows.get(key) || []), line]);
  }
  for (const [top, row] of rows) {
    for (const line of row) expect(Math.abs(line.top - row[0].top)).toBeLessThan(1);
    row.sort((a, b) => a.left - b.left);
    for (let i = 1; i < row.length; i++) {
      const prevEnd = row[i - 1].left + row[i - 1].width;
      expect(row[i].left - prevEnd).toBeLessThan(8);
    }
  }
  // No decoration-based underline may compete with the overlay.
  const highlightDecoration = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.textContent = "probe";
    document.documentElement.append(probe);
    const rule = [...document.styleSheets]
      .flatMap((sheet) => {
        try { return [...sheet.cssRules]; } catch { return []; }
      })
      .find((rule) => rule.selectorText === "::highlight(reader-notes)");
    probe.remove();
    return rule ? rule.style.textDecoration || null : null;
  });
  expect(highlightDecoration).toBeFalsy();

  // Reload and verify both body segments still paint without marking the footnote.
  await page.reload();
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  await expect
    .poll(async () => (await inspectCrossPagePaint()).markerCount)
    .toBe(2);
  const reloaded = await inspectCrossPagePaint();
  expect(reloaded.markerHitsFootnote).toBe(false);
  expect(reloaded.footnoteHasNote).toBe(false);
  expect(reloaded.paintedText).toContain("continues");
  expect(reloaded.paintedText).toContain("precision");
  expect(reloaded.paintedText).not.toContain("Inst. Bk. II");

  await tools(page, "notes");
  const noteCard = page.locator(".reader-note-item", {
    hasText: "Cross-page note over skipped footnote",
  });
  await expect(noteCard).toBeVisible();
  await expect(noteCard).not.toContainText("旧引用保留");
});
