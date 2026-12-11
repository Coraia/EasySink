import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import {
  goPage,
  pageCount,
  read,
  readerDefaults,
  requireDigitalPdf,
} from "./reader-helpers.js";

// #182: WebKit positions ::highlight() text decoration from the originating
// element's box. Word tokens live inside inline .source-unit spans while
// whitespace/punctuation used to hang directly off the block-level paragraph
// container, so note/selection underlines on one line rendered at two
// different vertical positions in WKWebView. Chromium paints both flat, so
// the render bug itself is invisible to this harness — what we can pin is the
// structural invariant the fix relies on: every non-empty text node inside a
// prose block container must be wrapped in an inline element.
test.beforeEach(({ page }) => readerDefaults(page));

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

function bareTextReport(page) {
  return page.evaluate(() => {
    const offenders = [];
    for (const el of document.querySelectorAll(
      "#article .reading-prose [data-block], #article .reading-prose .paragraph",
    )) {
      for (const node of el.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim())
          continue;
        offenders.push({
          block: el.dataset.block || null,
          tag: el.tagName,
          text: node.textContent.slice(0, 20),
        });
      }
    }
    const fills = document.querySelectorAll("#article .source-fill").length;
    const units = document.querySelectorAll("#article .source-unit").length;
    return { offenders, fills, units };
  });
}

test("prose text nodes are all wrapped in inline elements (#182 invariant)", async ({
  page,
  request,
}) => {
  const book = await importLongParagraphPdf(request);
  await read(page, book.pdf.reading_doc_id);
  const total = await pageCount(page);
  const pages = Math.min(total, 4);
  for (let p = 0; p < pages; p++) {
    const report = await bareTextReport(page);
    expect(report.units).toBeGreaterThan(0);
    expect(report.fills).toBeGreaterThan(0);
    expect(report.offenders).toEqual([]);
    if (p + 1 < pages) await goPage(page, p + 1);
  }
});
