import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import {
  pageCount,
  pageIndex,
  read,
  readerDefaults,
  requireDigitalPdf,
} from "./reader-helpers.js";

async function importFootnoteJumpPdf(request) {
  await requireDigitalPdf(request);
  const buffer = execFileSync(".venv/bin/python", [
    "-c",
    "import sys; sys.path.insert(0, 'tests'); from pdf_prose_fixture import pdf_fixture; sys.stdout.buffer.write(pdf_fixture('footnote-jump'))",
  ]);
  const response = await request.post("/api/pdf/imports", {
    multipart: {
      engine: "digital",
      file: {
        name: "footnote-jump.pdf",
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

test("PDF footnote rule image is dropped and superscript refs jump to footnote and back", async ({
  page,
  request,
}) => {
  await readerDefaults(page);
  await page.setViewportSize({ width: 920, height: 600 });
  await request.patch("/api/profile", { data: { density: 0 } });

  const book = await importFootnoteJumpPdf(request);
  const docId = book.pdf.reading_doc_id;
  const doc = await (await request.get(`/api/documents/${docId}`)).json();

  // The thin horizontal footnote separator line must NOT become an image_fallback block.
  expect(doc.blocks.filter((b) => b.type === "image_fallback")).toEqual([]);
  const footnotes = doc.blocks.filter((b) => b.type === "footnote");
  expect(footnotes.length).toBeGreaterThanOrEqual(1);
  expect(footnotes.flatMap((b) => b.footnote_references.map((r) => r.marker))).toEqual(["18", "19"]);

  await read(page, docId);
  expect(await pageCount(page)).toBeGreaterThanOrEqual(3);
  expect(await pageIndex(page)).toBe(0);
  await expect(page.locator("#article .paragraph-actions [data-pdf-note-link]")).toHaveCount(0);

  // Click inline superscript 18 on page 0 -> jumps to footnote on last page, no word card.
  const ref18 = page.locator("#article .pdf-footnote-ref", { hasText: "18" });
  await expect(ref18).toBeVisible();
  await ref18.click();
  await expect(page.locator("#article .footnote")).toBeVisible();
  await expect(page.locator("#article .paragraph-actions [data-pdf-note-link]")).toHaveCount(0);
  await expect(page.locator("#article .pdf-object")).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "注释详情" })).toHaveCount(0);
  expect(await pageIndex(page)).toBeGreaterThan(0);

  const returnPill = page.locator(".reader-page-caption .caption-end .pdf-footnote-return");
  await expect(returnPill).toBeVisible();
  await expect(returnPill).toHaveText("↩ 返回注号 18");
  const captionGeometry = await page.evaluate(() => {
    const pill = document.querySelector(".pdf-footnote-return").getBoundingClientRect();
    const total = document.querySelector("#reading-page-total").getBoundingClientRect();
    const footnote = document.querySelector("#article .footnote").getBoundingClientRect();
    const footer = document.querySelector("#article .pdf-page-furniture-bottom")?.getBoundingClientRect() || null;
    return {
      pillRight: pill.right,
      totalLeft: total.left,
      pillMidY: (pill.top + pill.bottom) / 2,
      totalMidY: (total.top + total.bottom) / 2,
      footnoteLeft: footnote.left,
      footnoteBottom: footnote.bottom,
      footerLeft: footer?.left ?? null,
      footerTop: footer?.top ?? null,
    };
  });
  expect(captionGeometry.pillRight).toBeLessThanOrEqual(captionGeometry.totalLeft);
  expect(Math.abs(captionGeometry.pillMidY - captionGeometry.totalMidY)).toBeLessThan(4);
  if (captionGeometry.footerLeft !== null) {
    expect(Math.abs(captionGeometry.footerLeft - captionGeometry.footnoteLeft)).toBeLessThanOrEqual(1);
    expect(captionGeometry.footerTop - captionGeometry.footnoteBottom).toBeLessThan(60);
    await expect(page.locator("#article .pdf-page-furniture-bottom .pdf-furniture-control").first()).toBeVisible();
  }

  // Click return pill -> returns to page 0 and hides the pill.
  await returnPill.click();
  await expect.poll(() => pageIndex(page)).toBe(0);
  await expect(returnPill).toBeHidden();

  // Jump again via ref 18, then click footnote superscript 19 directly -> jumps back to ref 19.
  await page.locator("#article .pdf-footnote-ref", { hasText: "18" }).click();
  await expect(page.locator("#article .footnote")).toBeVisible();
  const back19 = page.locator("#article .pdf-footnote-back", { hasText: "19" });
  await expect(back19).toBeVisible();
  await back19.click();
  await expect(page.locator("#article .pdf-footnote-ref", { hasText: "19" })).toBeVisible();
  await expect(returnPill).toBeHidden();
});
