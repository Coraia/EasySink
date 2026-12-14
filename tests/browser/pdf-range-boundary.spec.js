// #197 acceptance: mid-range page-end must not show the footer button, and
// turning past a range end must land seamlessly in the next range (footer
// book-pages/progress monotonic, split paragraphs continuing inline). The
// second test freezes the load-time payload the way a reader opened while
// conversion was still publishing ranges sees it, pinning the boundary
// refresh-and-retry against regression.

import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { read, readerDefaults, requireDigitalPdf } from "./reader-helpers.js";

async function importPDF(request, name, count) {
  await requireDigitalPdf(request);
  const buffer = execFileSync(".venv/bin/python", [
    "-c",
    "import sys; sys.path.insert(0, 'tests'); from pdf_prose_fixture import pdf_fixture; sys.stdout.buffer.write(pdf_fixture(sys.argv[1]))",
    name,
  ]);
  const response = await request.post("/api/pdf/imports", {
    multipart: {
      engine: "digital",
      file: { name: name + ".pdf", mimeType: "application/pdf", buffer },
    },
  });
  expect(response.ok()).toBeTruthy();
  const { book_id } = await response.json();
  const book = async () =>
    (await request.get(`/api/pdf/books/${book_id}`)).json();
  await expect.poll(async () => (await book()).pdf.ready_pages).toBe(count);
  return book();
}

const docId = (page) => page.url().match(/read\/(\d+)/)?.[1];
const pageIndex = async (page) =>
  Number(await page.locator(".reader").getAttribute("data-page-index"));
const pageCount = async (page) => {
  await expect(page.locator(".reader")).toHaveAttribute(
    "data-pagination-ready",
    "true",
  );
  return Number(await page.locator(".reader").getAttribute("data-page-count"));
};

test("range boundary: mid-range end hides footer button and turn continues seamlessly", async ({
  page,
  request,
}) => {
  await readerDefaults(page);
  await page.setViewportSize({ width: 1000, height: 700 });
  await request.patch("/api/profile", { data: { density: 0 } });
  const book = await importPDF(request, "range-edge", 9);
  expect(book.pdf.ranges.length).toBe(2);
  const [first, second] = book.pdf.ranges;
  expect(first.end_page).toBe(8);
  expect(second.start_page).toBe(9);

  await read(page, first.doc_id);
  const end = page.locator("#reading-end");

  for (let guard = 0; guard < 40; guard++) {
    const index = await pageIndex(page);
    const count = await pageCount(page);
    if (index + 1 >= count) break;
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => pageIndex(page)).toBeGreaterThan(index);
  }
  const lastIndex = await pageIndex(page);
  const lastCount = await pageCount(page);
  expect(lastIndex + 1).toBe(lastCount);
  const footerAtEnd = await page.locator("#reading-page-total").textContent();
  expect(footerAtEnd).toMatch(/原页 \d/);

  // #197 complaint 1: mid-range last page must not expose any footer button.
  await page.locator("#show-tools").click();
  expect(await end.isHidden()).toBe(true);
  await page.locator("#chrome-dismiss").click({ position: { x: 20, y: 150 } });
  await expect(page.locator(".reader")).toHaveAttribute(
    "data-chrome",
    "closed",
  );

  // #197 complaint 2: one more forward turn must land in the next range
  // without leaving the reading view.
  const progressBefore = await page
    .locator(".read-progress div")
    .evaluate((el) => parseFloat(el.style.width));
  await page.keyboard.press("ArrowRight");
  await expect
    .poll(() => docId(page), { timeout: 10000 })
    .toBe(String(second.doc_id));
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  const progressAfter = await page
    .locator(".read-progress div")
    .evaluate((el) => parseFloat(el.style.width));
  expect(progressAfter).toBeGreaterThan(progressBefore);
  const nextLabel = await page.locator("#reading-page-total").textContent();
  expect(nextLabel).toMatch(/原页 \d/);
  // The paragraph split across the range boundary must continue inline in
  // the next range's first spread.
  await expect(page.locator("#article")).toContainText(
    "to the laboratory for a second round of testing",
  );
});

test("stale load-time neighbors refresh at the boundary and the turn continues", async ({
  page,
  request,
}) => {
  await readerDefaults(page);
  await page.setViewportSize({ width: 1000, height: 700 });
  await request.patch("/api/profile", { data: { density: 0 } });
  const book = await importPDF(request, "range-edge", 9);
  const [first, second] = book.pdf.ranges;

  // Freeze the document payload the way a reader opened mid-conversion sees
  // it: only the first range published, no knowledge of later ranges.
  await page.route(
    new RegExp(`/api/documents/${first.doc_id}(\\?|$)`),
    async (route) => {
      const response = await route.fetch();
      const doc = await response.json();
      if (doc.pdf) {
        doc.pdf.ranges = doc.pdf.ranges.filter(
          (range) => range.doc_id === first.doc_id,
        );
        doc.pdf.ready_pages = first.ready_count;
      }
      if (Array.isArray(doc.chapters))
        doc.chapters = doc.chapters.filter(
          (chapter) => chapter.doc_id === first.doc_id,
        );
      return route.fulfill({ response, json: doc });
    },
  );

  await read(page, first.doc_id);
  for (let guard = 0; guard < 40; guard++) {
    const index = Number(
      await page.locator(".reader").getAttribute("data-page-index"),
    );
    await expect(page.locator(".reader")).toHaveAttribute(
      "data-pagination-ready",
      "true",
    );
    const count = Number(
      await page.locator(".reader").getAttribute("data-page-count"),
    );
    if (index + 1 >= count) break;
    await page.keyboard.press("ArrowRight");
    await expect
      .poll(() =>
        page.locator(".reader").getAttribute("data-page-index").then(Number),
      )
      .toBeGreaterThan(index);
  }
  const docIdNow = () => page.url().match(/read\/(\d+)/)?.[1];
  await page.keyboard.press("ArrowRight");
  await expect.poll(docIdNow, { timeout: 10000 }).toBe(String(second.doc_id));
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  const turns = JSON.parse(
    (await page.locator(".reader").getAttribute("data-range-turns")) || "[]",
  );
  expect(
    turns.some((turn) => turn.to === second.doc_id && turn.completed),
  ).toBe(true);
});

test("physical book edges report book start/end, never the preparation-gap hint", async ({
  page,
  request,
}) => {
  await readerDefaults(page);
  await page.setViewportSize({ width: 1000, height: 700 });
  await request.patch("/api/profile", { data: { density: 0 } });
  const book = await importPDF(request, "range-edge", 9);
  const [first, second] = book.pdf.ranges;

  // Forward past the final range's last page: the book edge, not a gap.
  await read(page, second.doc_id);
  for (let guard = 0; guard < 40; guard++) {
    await expect(page.locator(".reader")).toHaveAttribute(
      "data-pagination-ready",
      "true",
    );
    const index = Number(
      await page.locator(".reader").getAttribute("data-page-index"),
    );
    const count = Number(
      await page.locator(".reader").getAttribute("data-page-count"),
    );
    if (index + 1 >= count) break;
    await page.keyboard.press("ArrowRight");
    await expect
      .poll(() =>
        page.locator(".reader").getAttribute("data-page-index").then(Number),
      )
      .toBeGreaterThan(index);
  }
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#toast")).toContainText("已到全书末尾");
  await expect(page.locator("#toast")).not.toContainText("尚未准备");

  // Backward past the first range's first page: same book-edge contract.
  // Reopening restores the saved position, so walk back to page one first.
  await read(page, first.doc_id);
  for (let guard = 0; guard < 40; guard++) {
    await expect(page.locator(".reader")).toHaveAttribute(
      "data-pagination-ready",
      "true",
    );
    const index = Number(
      await page.locator(".reader").getAttribute("data-page-index"),
    );
    if (index === 0) break;
    await page.keyboard.press("ArrowLeft");
    await expect
      .poll(() =>
        page.locator(".reader").getAttribute("data-page-index").then(Number),
      )
      .toBeLessThan(index);
  }
  expect(
    Number(await page.locator(".reader").getAttribute("data-page-index")),
  ).toBe(0);
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator("#toast")).toContainText("已到全书开头");
  await expect(page.locator("#toast")).not.toContainText("尚未准备");
});
