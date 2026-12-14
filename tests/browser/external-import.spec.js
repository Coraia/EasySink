import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";

function buildSyntheticEpub() {
  const script = `
import base64, io, zipfile
out = io.BytesIO()
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("mimetype", "application/epub+zip")
    z.writestr("META-INF/container.xml", '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>')
    z.writestr("book.opf", '<package><metadata><title>Signal and Craft</title><creator>Ada Writer</creator></metadata><manifest><item id="c1" href="c1.xhtml"/><item id="c2" href="c2.xhtml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>')
    z.writestr("c1.xhtml", '<html><body><h1>Chapter One</h1><p>Clarity emerges when every sentence carries one unmistakable idea.</p><p>Repeated chorus line appears in both chapters verbatim.</p></body></html>')
    z.writestr("c2.xhtml", '<html><body><h1>Chapter Two</h1><p>Repeated chorus line appears in both chapters verbatim.</p></body></html>')
print(base64.b64encode(out.getvalue()).decode())
`;
  return Buffer.from(
    execFileSync(".venv/bin/python", ["-c", script], { encoding: "utf-8" }).trim(),
    "base64",
  );
}

test("external JSON booklist imports as immutable digests, appears in A2/A3, and binds local EPUB with unique anchor matching (#138)", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "＋ 添加阅读" }).click();

  const booklistJson = JSON.stringify({
    books: [
      {
        title: "Signal and Craft",
        author: "Ada Writer",
        external_uid: "e2e-signal-craft-1",
        progress: 0.35,
        highlights: [
          {
            uid: "e2e-hl-unique",
            chapter_title: "Chapter One",
            quote: "Clarity emerges when every sentence carries one unmistakable idea.",
            note: "Unique anchor candidate",
          },
          {
            uid: "e2e-hl-ambiguous",
            chapter_title: "Chapter One",
            quote: "Repeated chorus line appears in both chapters verbatim.",
            note: "Must not guess",
          },
          {
            uid: "e2e-hl-missing",
            chapter_title: "Chapter Three",
            quote: "This sentence is intentionally absent from the local EPUB copy.",
            note: "",
          },
        ],
      },
    ],
  });

  await page.locator("#upload-file").setInputFiles({
    name: "external-shelf.json",
    mimeType: "application/json",
    buffer: Buffer.from(booklistJson, "utf-8"),
  });

  await expect(page.locator("#upload-state")).toContainText("新增 1 本书");
  await expect(page.locator("#upload-state")).toContainText("新增 3 条划线");
  await page.locator("#open-import").click();

  // External book page shows bind panel and immutable digest chapters.
  await expect(page.locator("#external-bind-panel")).toBeVisible();
  await expect(page.locator("h1")).toHaveText("Signal and Craft");

  // A2 Shelf lists the external book without leaking digest chapters as standalone articles.
  await page.goto("/#/library");
  await expect(page.locator(".catalog-entry")).toHaveCount(1);
  await expect(page.locator(".catalog-entry").first()).toContainText("Signal and Craft");
  await expect(page.locator(".catalog-entry").first()).toContainText("外部书单 · 3 条摘录");

  // A3 Notes displays the imported highlights and notes grouped under the book.
  await page.goto("/#/notes");
  await expect(page.locator(".notes-summary")).toHaveCount(1);
  await expect(page.locator(".notes-summary").first()).toContainText("Signal and Craft");

  // Open external book page and bind local EPUB directly via #external-bind-file.
  const booksBefore = await (await request.get("/api/library/books")).json();
  const extBook = booksBefore.find((b) => b.title === "Signal and Craft");
  expect(extBook.source).toBe("external");
  await page.goto(`/#/book/${extBook.id}`);
  await expect(page.locator("#external-bind-file")).toBeAttached();

  await page.locator("#external-bind-file").setInputFiles({
    name: "signal-and-craft.epub",
    mimeType: "application/epub+zip",
    buffer: buildSyntheticEpub(),
  });

  // Redirects to the bound EPUB book page with exact match breakdown.
  await expect(page.locator("#external-bound-panel")).toBeVisible();
  await expect(page.locator("#external-bound-panel")).toContainText("共 3 条");
  await expect(page.locator("#external-bound-panel")).toContainText("已回挂原文 1 条");
  await expect(page.locator("#external-bound-panel")).toContainText("未定位 2 条");
  await expect(page.locator("#external-bound-panel")).toContainText("多处匹配 1");
  await expect(page.locator("#external-bound-panel")).toContainText("未找到 1");

  // A2 Shelf collapses shadow external book into one EPUB entry with no leaked digest docs.
  await page.goto("/#/library");
  await expect(page.locator(".catalog-entry")).toHaveCount(1);
  await expect(page.locator(".catalog-entry").first()).toContainText("摘录 1/3");

  // A3 Notes jumps from the matched highlight directly into the real EPUB chapter.
  await page.goto("/#/notes");
  await expect(page.locator(".notes-summary", { hasText: "Signal and Craft" })).toHaveCount(1);
  await page.locator(".notes-summary", { hasText: "Signal and Craft" }).first().click();
  const matchedEntry = page.locator(".notes-entry", {
    hasText: "Clarity emerges when every sentence carries one unmistakable idea.",
  });
  await expect(matchedEntry.first()).toBeVisible();
  await matchedEntry.first().getByRole("button", { name: "回原文 →" }).click();
  await expect(page.locator("#article")).toContainText(
    "Clarity emerges when every sentence carries one unmistakable idea.",
  );

  // Clean up test books via API so isolated test DB stays tidy.
  const booksAfter = await (await request.get("/api/library/books")).json();
  for (const b of booksAfter) {
    await request.delete(`/api/library/books/${b.id}`);
  }
});
