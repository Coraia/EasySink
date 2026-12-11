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
