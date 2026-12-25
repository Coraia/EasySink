import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { read, readerDefaults } from "./reader-helpers.js";

function epubFixture() {
  return execFileSync(".venv/bin/python", ["-c", `
import io, zipfile
out = io.BytesIO()
with zipfile.ZipFile(out, "w") as z:
    z.writestr("mimetype", "application/epub+zip")
    z.writestr("META-INF/container.xml", '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>')
    z.writestr("ch1.xhtml", '<html><body><h1>Chapter</h1><p>The doctrine of God<a href="notes.xhtml#fn1">1</a> remains the starting point.</p></body></html>')
    z.writestr("notes.xhtml", '<html><body><h1>Notes</h1><aside epub:type="footnote" id="fn1"><p>1 See the opening chapter.</p></aside></body></html>')
    z.writestr("book.opf", '<package><metadata><title>Footnote Book</title></metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="notes.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>')
import sys
sys.stdout.buffer.write(out.getvalue())
`]);
}

test("EPUB footnote markers jump across chapters and return", async ({ page, request }) => {
  await readerDefaults(page);
  const imported = await request.post("/api/import", {
    multipart: { file: { name: "notes.epub", mimeType: "application/epub+zip", buffer: epubFixture() } },
  });
  expect(imported.ok()).toBeTruthy();
  const book = await imported.json();
  const chapter = book.chapters[0].doc_id;
  const notes = book.chapters[1].doc_id;
  await read(page, chapter);
  const ref = page.locator("#article .pdf-footnote-ref", { hasText: "1" });
  await expect(ref).toBeVisible();
  await ref.click();
  await expect(page).toHaveURL(new RegExp(`#/read/${notes}$`));
  await expect(page.locator("#article .footnote")).toBeVisible();
  const back = page.locator(".pdf-footnote-return");
  await expect(back).toBeVisible();
  await back.click();
  await expect(page).toHaveURL(new RegExp(`#/read/${chapter}$`));
  await expect(page.locator("#article .pdf-footnote-ref", { hasText: "1" })).toBeVisible();
});

test("phone touch taps EPUB footnote marker and return pill does not leak across books", async ({ browser, request }) => {
  const imported = await request.post("/api/import", {
    multipart: { file: { name: "touch-notes.epub", mimeType: "application/epub+zip", buffer: epubFixture() } },
  });
  expect(imported.ok()).toBeTruthy();
  const book = await imported.json();
  const chapter = book.chapters[0].doc_id;
  const notes = book.chapters[1].doc_id;
  const other = await (await request.post("/api/documents", {
    data: { title: "Other Book", text: "A completely separate book without footnotes." },
  })).json();

  const context = await browser.newContext({
    viewport: { width: 393, height: 852 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  try {
    await readerDefaults(page);
    await read(page, chapter);
    const ref = page.locator("#article .pdf-footnote-ref", { hasText: "1" });
    await expect(ref).toBeVisible();
    await ref.tap();
    await expect(page).toHaveURL(new RegExp(`#/read/${notes}$`));
    await expect(page.locator(".pdf-footnote-return")).toBeVisible();
    // Opening a different book must never show the previous book's footnote return pill.
    await read(page, other.id);
    await expect(page.locator(".pdf-footnote-return")).toBeHidden();
  } finally {
    await context.close();
  }
});
