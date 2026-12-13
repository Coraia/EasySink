// Bidirectional pagination consistency (#174): forward and backward page turns
// must produce identical (block_id, start, end) slices for the same position.
// Authored from the #174 measurement probe; passing on the synthetic fixture
// means the round-trip invariant holds for uniform long paragraphs.

import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import {
  pageCount,
  pageIndex,
  read,
  readerDefaults,
  requireDigitalPdf,
} from "./reader-helpers.js";

async function nextPage(page) {
  const before = await pageIndex(page);
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => pageIndex(page)).toBeGreaterThan(before);
}

async function prevPage(page) {
  const before = await pageIndex(page);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => pageIndex(page)).toBeLessThan(before);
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

async function captureSpreadSlices(page) {
  return page.evaluate(() => ({
    pageIndex: Number(document.querySelector(".reader")?.dataset.pageIndex),
    leaves: [...document.querySelectorAll("#article > .page-leaf")].map((leaf) =>
      [...leaf.querySelectorAll("[data-block]")].map((el) => ({
        block_id: el.dataset.block,
        start: Number(el.dataset.start),
        end: Number(el.dataset.end),
      })),
    ),
  }));
}

for (const layout of ["single", "double"]) {
  test(`bidirectional round-trip keeps identical slices (${layout} layout)`, async ({
    page,
    request,
  }) => {
    await readerDefaults(page);
    await page.addInitScript((mode) => {
      localStorage.setItem("wr2:page-layout", JSON.stringify(mode));
    }, layout);
    await page.setViewportSize(
      layout === "double" ? { width: 1280, height: 650 } : { width: 920, height: 620 },
    );
    await request.patch("/api/profile", { data: { density: 0 } });

    const book = await importLongParagraphPdf(request);
    await read(page, book.pdf.reading_doc_id);
    const total = await pageCount(page);
    expect(total).toBeGreaterThanOrEqual(4);

    const step = layout === "double" ? 2 : 1;
    const turns = Math.min(3, Math.floor((total - 1) / step));
    const forward = [await captureSpreadSlices(page)];
    for (let i = 0; i < turns; i++) {
      await nextPage(page);
      forward.push(await captureSpreadSlices(page));
    }

    const backward = [await captureSpreadSlices(page)];
    for (let i = 0; i < turns; i++) {
      await prevPage(page);
      backward.push(await captureSpreadSlices(page));
    }
    backward.reverse();

    console.log(JSON.stringify({ layout, turns, forward, backward }, null, 2));
    expect(backward).toEqual(forward);
  });
}

async function importPdfCase(request, caseName, expectedPages) {
  await requireDigitalPdf(request);
  const buffer = execFileSync(".venv/bin/python", [
    "-c",
    `import sys; sys.path.insert(0, 'tests'); from pdf_prose_fixture import pdf_fixture; sys.stdout.buffer.write(pdf_fixture(${JSON.stringify(caseName)}))`,
  ]);
  const response = await request.post("/api/pdf/imports", {
    multipart: {
      engine: "digital",
      file: {
        name: `${caseName}.pdf`,
        mimeType: "application/pdf",
        buffer,
      },
    },
  });
  expect(response.ok()).toBeTruthy();
  const { book_id } = await response.json();
  const book = async () =>
    (await request.get(`/api/pdf/books/${book_id}`)).json();
  await expect.poll(async () => (await book()).pdf.ready_pages).toBe(expectedPages);
  return book();
}

for (const layout of ["single", "double"]) {
  test(`reopened long-paragraph PDF keeps identical slices on backward and forward turns (${layout} layout)`, async ({
    page,
    request,
  }) => {
    await readerDefaults(page);
    await page.addInitScript((mode) => {
      localStorage.setItem("wr2:page-layout", JSON.stringify(mode));
    }, layout);
    await page.setViewportSize(
      layout === "double" ? { width: 1280, height: 650 } : { width: 920, height: 620 },
    );
    await request.patch("/api/profile", { data: { density: 0 } });

    const book = await importPdfCase(request, "long-paragraph", 1);
    const docId = book.pdf.reading_doc_id;
    const doc = await (await request.get(`/api/documents/${docId}?compact=true`)).json();
    await request.put(`/api/documents/${docId}/progress`, {
      data: {
        scroll_ratio: 0,
        anchor: { block_id: doc.blocks[0].id, start: 0, end: 0, version: doc.version },
      },
    });
    await read(page, docId);
    const total = await pageCount(page);
    expect(total).toBeGreaterThanOrEqual(3);

    // Record canonical forward spreads from page 0.
    const step = layout === "double" ? 2 : 1;
    const turns = Math.min(3, Math.floor((total - 1) / step));
    const canonicalForward = [await captureSpreadSlices(page)];
    for (let i = 0; i < turns; i++) {
      await nextPage(page);
      canonicalForward.push(await captureSpreadSlices(page));
    }

    // Persist progress at the landed spread and reopen so presentedView is active.
    const targetAnchor = await page.evaluate(() => {
      const p = document.querySelector(".reader")?.dataset.sourcePosition;
      return p ? JSON.parse(p) : null;
    });
    expect(targetAnchor?.block_id).toBeTruthy();
    await page.goto("/health");
    const saved = await request.put(`/api/documents/${docId}/progress`, {
      data: { scroll_ratio: targetAnchor.ratio || 0, anchor: targetAnchor },
    });
    expect(saved.ok()).toBeTruthy();

    await read(page, docId);
    const reopened = await captureSpreadSlices(page);
    expect(reopened.leaves).toEqual(canonicalForward.at(-1).leaves);

    // Turn backward all the way to the start, then forward back to the reopened spread.
    const backward = [reopened];
    for (let i = 0; i < turns; i++) {
      await prevPage(page);
      backward.push(await captureSpreadSlices(page));
    }
    backward.reverse();
    expect(backward.map((s) => s.leaves)).toEqual(
      canonicalForward.map((s) => s.leaves),
    );

    const returnForward = [await captureSpreadSlices(page)];
    for (let i = 0; i < turns; i++) {
      await nextPage(page);
      returnForward.push(await captureSpreadSlices(page));
    }
    expect(returnForward.map((s) => s.leaves)).toEqual(
      canonicalForward.map((s) => s.leaves),
    );
  });
}

test("reversePages on non-canonical mixed-block PDF anchor keeps consistent height and round-trip slices (#174)", async ({
  page,
  request,
}) => {
  await readerDefaults(page);
  await page.addInitScript(() => {
    localStorage.setItem("wr2:page-layout", JSON.stringify("single"));
  });
  await page.setViewportSize({ width: 920, height: 620 });
  await request.patch("/api/profile", { data: { density: 0 } });

  const book = await importPdfCase(request, "cross-page-selection", 3);
  const docId = book.pdf.reading_doc_id;
  const doc = await (await request.get(`/api/documents/${docId}?compact=true`)).json();
  const lateBlock = doc.blocks.at(-1);
  // Save a mid-paragraph anchor that does not align to any canonical page boundary,
  // forcing preparePresentation(-1) through reversePages().
  const midStart = Math.max(10, Math.floor(lateBlock.text.length / 2));
  const wordStart = lateBlock.text.indexOf(" ", midStart) + 1;
  const saved = await request.put(`/api/documents/${docId}/progress`, {
    data: {
      scroll_ratio: 0.85,
      anchor: {
        block_id: lateBlock.id,
        start: wordStart,
        end: wordStart,
        version: doc.version,
      },
    },
  });
  expect(saved.ok()).toBeTruthy();

  await read(page, docId);
  const startSpread = await captureSpreadSlices(page);
  expect(startSpread.leaves[0][0].block_id).toBe(lateBlock.id);
  expect(startSpread.leaves[0][0].start).toBe(wordStart);

  await prevPage(page);
  const prevSpread = await captureSpreadSlices(page);
  expect(prevSpread.leaves[0].length).toBeGreaterThan(0);
  // Every leaf built by reversePages() must fit inside the page leaf without overflowing.
  const overflow = await page.evaluate(() => {
    const leaf = document.querySelector("#article > .page-leaf");
    const prose = leaf?.querySelector(".reading-prose");
    return prose && leaf ? prose.scrollHeight - leaf.clientHeight : 0;
  });
  expect(overflow).toBeLessThanOrEqual(2);

  await nextPage(page);
  const returned = await captureSpreadSlices(page);
  expect(returned.leaves).toEqual(startSpread.leaves);
});
