import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import {
  enableAll,
  focus,
  pageCount,
  pageIndex,
  read,
  readerDefaults,
  requireDigitalPdf,
} from "./reader-helpers.js";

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
    return { x: end ? box.right - 0.5 : box.left + 0.5, y: box.top + box.height / 2 };
  }, atEnd);
}

test("double-page same-spread drag skips intermediate footnote and supports standalone footnote selection", async ({
  page,
  request,
}) => {
  await readerDefaults(page);
  await page.addInitScript(() => {
    localStorage.setItem("wr2:page-layout", JSON.stringify("double"));
  });
  await enableAll(request);
  await request.patch("/api/profile", { data: { density: 0, vocab_size: 8000 } });
  await page.setViewportSize({ width: 1280, height: 650 });

  const book = await importCrossPagePdf(request);
  const docId = book.pdf.reading_doc_id;
  const doc = await (await request.get(`/api/documents/${docId}`)).json();
  const footnotes = doc.blocks.filter((b) => b.type === "footnote");
  expect(footnotes.length).toBeGreaterThanOrEqual(2);
  const fn1 = footnotes[0];

  await read(page, docId);
  await focus(page);
  await expect(page.locator("#article")).toHaveAttribute("data-layout", "double");
  expect(await pageCount(page)).toBeGreaterThanOrEqual(3);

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

  const menu = page.locator("#reading-selection");
  await expect(menu).toBeVisible();
  const quoteText = await page.evaluate(() => {
    const readerQuote = document.querySelector("#reading-selection .selection-quote")?.textContent || "";
    const rects = [...document.querySelectorAll("#article .selection-rect")].map((node) => node.getBoundingClientRect());
    const nonBody = [...document.querySelectorAll("#article .pdf-page-furniture, #article .footnote")].map((node) => node.getBoundingClientRect());
    const hitsNonBody = nonBody.some((other) =>
      rects.some(
        (rect) =>
          Math.min(rect.right, other.right) - Math.max(rect.left, other.left) > 2 &&
          Math.min(rect.bottom, other.bottom) - Math.max(rect.top, other.top) > 2,
      ),
    );
    return { readerQuote, rectCount: rects.length, hitsNonBody };
  });
  expect(quoteText.readerQuote).toContain("continues");
  expect(quoteText.readerQuote).not.toContain("Inst. Bk. II");
  expect(quoteText.rectCount).toBeGreaterThan(0);
  expect(quoteText.hitsNonBody).toBe(false);

  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await menu.getByRole("button", { name: "复制", exact: true }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain("continues");
  expect(copied).toContain("precision");
  expect(copied).not.toContain("Inst. Bk. II");

  await page.evaluate(() => navigator.clipboard.writeText(""));
  await page.keyboard.press("ControlOrMeta+c");
  const keyCopied = await page.evaluate(() => navigator.clipboard.readText());
  expect(keyCopied).toBe(copied);

  // Highlight across skipped footnote succeeds.
  await menu.locator('[data-selection-action="collections-highlight"]').click();
  await expect(page.locator("#article .collections-mark").first()).toBeVisible();

  // Save a note on the cross-page selection.
  await menu.locator('[data-selection-action="notes"]').click();
  const noteInput = page.locator("#note-body");
  await expect(noteInput).toBeVisible();
  await noteInput.fill("Cross page note skipping footnote");
  await page.locator("#note-done").click();
  await expect(page.locator("#tool-panel")).toBeHidden();
  await expect
    .poll(async () => {
      const notes = await (await request.get(`/api/notes?doc_id=${docId}`)).json();
      return notes.find((n) => n.body === "Cross page note skipping footnote") || null;
    })
    .toBeTruthy();
  const savedNotes = await (await request.get(`/api/notes?doc_id=${docId}`)).json();
  const savedNote = savedNotes.find((n) => n.body === "Cross page note skipping footnote");
  expect(savedNote.quote).toContain("continues");
  expect(savedNote.quote).toContain("precision");
  expect(savedNote.quote).not.toContain("Inst. Bk. II");
  await focus(page);
  await page.locator("[data-selection-clear]").click();

  // Standalone selection inside footnote 18 still works normally.
  const fnStart = await wordPoint(page, page.locator('#article .footnote [data-word="Inst"]').first(), false);
  const fnEnd = await wordPoint(page, page.locator('#article .footnote [data-word="XVI"]').first(), true);
  await page.mouse.move(fnStart.x, fnStart.y);
  await page.mouse.down();
  await page.mouse.move(fnEnd.x, fnEnd.y, { steps: 10 });
  await page.mouse.up();
  await expect(menu.locator(".selection-quote")).toContainText("Inst");
  await expect(menu.locator(".selection-quote")).toContainText("XVI");
});

test("cross-spread extension via extend-next button and handle fine-tuning", async ({
  page,
  request,
}) => {
  await readerDefaults(page);
  await enableAll(request);
  await request.patch("/api/profile", { data: { density: 0, vocab_size: 8000 } });
  await page.setViewportSize({ width: 900, height: 600 });

  const book = await importCrossPagePdf(request);
  const docId = book.pdf.reading_doc_id;
  await read(page, docId);
  await focus(page);
  expect(await pageCount(page)).toBeGreaterThanOrEqual(3);
  expect(await pageIndex(page)).toBe(0);

  const firstPage = page.locator("#article > .page-leaf").first();
  const startWord = firstPage.locator('p:not(.footnote) [data-word="historical"]').first();
  const endWord = firstPage.locator('p:not(.footnote) [data-word="continuity"]').first();
  const s = await wordPoint(page, startWord, false);
  const e = await wordPoint(page, endWord, true);
  await page.mouse.move(s.x, s.y);
  await page.mouse.down();
  await page.mouse.move(e.x, e.y, { steps: 12 });
  await page.mouse.up();

  const menu = page.locator("#reading-selection");
  const extendBtn = menu.locator('[data-selection-action="extend-next"]');
  await expect(extendBtn).toBeVisible();
  await extendBtn.click();

  await expect.poll(() => pageIndex(page)).toBe(1);
  await expect(menu).toBeVisible();

  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await menu.getByRole("button", { name: "复制", exact: true }).click();
  const extendedCopy = await page.evaluate(() => navigator.clipboard.readText());
  expect(extendedCopy).toContain("historical");
  expect(extendedCopy.length).toBeGreaterThan("historical traces continuity".length + 20);
  expect(extendedCopy).not.toContain("Inst. Bk. II");

  // Start handle is off-screen on page 0 so hidden; end handle is visible on page 1.
  await expect(page.locator('[data-selection-edge="start"]')).toBeHidden();
  const endHandle = page.locator('[data-selection-edge="end"]');
  await expect(endHandle).toBeVisible();

  // Drag end handle to fine-tune endpoint on page 1 while keeping start anchored on page 0.
  const targetWord = page.locator('#article > .page-leaf p:not(.footnote) [data-word]').first();
  const targetPt = await wordPoint(page, targetWord, true);
  const handleBox = await endHandle.boundingBox();
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetPt.x, targetPt.y, { steps: 12 });
  await page.mouse.up();

  await expect(menu).toBeVisible();
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await menu.getByRole("button", { name: "复制", exact: true }).click();
  const tunedCopy = await page.evaluate(() => navigator.clipboard.readText());
  expect(tunedCopy.startsWith("historical")).toBe(true);
  expect(tunedCopy.length).toBeLessThan(extendedCopy.length);
  expect(tunedCopy).not.toContain("Inst. Bk. II");
});

test("cross-spread extension via dragging end handle to outer right edge auto-turns spread", async ({
  page,
  request,
}) => {
  await readerDefaults(page);
  await page.addInitScript(() => {
    localStorage.setItem("wr2:page-layout", JSON.stringify("double"));
  });
  await enableAll(request);
  await request.patch("/api/profile", { data: { density: 0, vocab_size: 8000 } });
  await page.setViewportSize({ width: 1280, height: 650 });

  const book = await importCrossPagePdf(request);
  const docId = book.pdf.reading_doc_id;
  await read(page, docId);
  await focus(page);
  expect(await pageCount(page)).toBeGreaterThanOrEqual(4);
  expect(await pageIndex(page)).toBe(0);

  const rightLeaf = page.locator("#article > .page-leaf").nth(1);
  const startWord = rightLeaf.locator('p:not(.footnote) [data-word="elaborates"]').first();
  const endWord = rightLeaf.locator('p:not(.footnote) [data-word="precision"]').first();
  await expect(startWord).toBeVisible();
  await expect(endWord).toBeVisible();

  const s = await wordPoint(page, startWord, false);
  const e = await wordPoint(page, endWord, true);
  await page.mouse.move(s.x, s.y);
  await page.mouse.down();
  await page.mouse.move(e.x, e.y, { steps: 10 });
  await page.mouse.up();

  const endHandle = page.locator('[data-selection-edge="end"]');
  await expect(endHandle).toBeVisible();
  const handleBox = await endHandle.boundingBox();
  const leafBox = await rightLeaf.boundingBox();

  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  // Move into outer right edge zone and dwell to trigger auto-turn to Spread 1.
  await page.mouse.move(leafBox.x + leafBox.width - 4, leafBox.y + leafBox.height / 2, { steps: 10 });
  await expect.poll(() => pageIndex(page)).toBe(2);

  // Move pointer onto a body word on Spread 1 and release.
  const spread1Word = page.locator('#article > .page-leaf p:not(.footnote) [data-word="carries"]').first();
  await expect(spread1Word).toBeVisible();
  const target = await wordPoint(page, spread1Word, true);
  await page.mouse.move(target.x, target.y, { steps: 10 });
  await page.mouse.up();

  const menu = page.locator("#reading-selection");
  await expect(menu).toBeVisible();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await menu.getByRole("button", { name: "复制", exact: true }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain("elaborates");
  expect(copied).toContain("carries");
  expect(copied).not.toContain("Geref. Dogm.");

  await menu.locator('[data-selection-action="collections-highlight"]').click();
  await expect(page.locator("#article .collections-mark").first()).toBeVisible();
});
