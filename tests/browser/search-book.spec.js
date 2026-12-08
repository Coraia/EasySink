import { test, expect } from "@playwright/test";
import { read, tools, readerDefaults, enableAll, goPage, pageCount } from "./reader-helpers.js";

async function createBook(request) {
  const createdBook = await request.post("/api/library/books", {
    data: { title: "Search Book " + Date.now(), author: "Test Author" },
  });
  expect(createdBook.ok()).toBeTruthy();
  const book = await createdBook.json();

  const chapters = [
    {
      title: "Chapter 1",
      text: "Introduction to perception.\n\nOpening notes about focus and reading attention.",
    },
    {
      title: "Chapter 2",
      text: "Middle section.\n\nTransitional discussion of memory and reflection.",
    },
    {
      title: "Chapter 3",
      text: "# Phenomenology Milestone\n\nLonger paragraph explaining how phenomenology connects perception across chapters.",
    },
  ];

  const docIds = [];
  for (const ch of chapters) {
    const docRes = await request.post("/api/documents", {
      data: { title: ch.title, text: ch.text },
    });
    expect(docRes.ok()).toBeTruthy();
    const doc = await docRes.json();
    const adoptRes = await request.post(
      `/api/library/books/${book.id}/adopt/${doc.id}`,
    );
    expect(adoptRes.ok()).toBeTruthy();
    docIds.push(doc.id);
  }
  return { bookId: book.id, docIds };
}

test.beforeEach(async ({ page, request }) => {
  await readerDefaults(page);
  await enableAll(request);
  page.__errors = [];
  page.on("pageerror", (e) => page.__errors.push(e.message));
});

test.afterEach(async ({ page }) => {
  expect(page.__errors).toEqual([]);
});

test("whole-book search finds cross-chapter headings, jumps cleanly, and filters scope", async ({
  page,
  request,
}) => {
  const { docIds } = await createBook(request);
  await read(page, docIds[0]);

  await tools(page, "search");
  await expect(page.locator('[data-search-scope="book"]')).toHaveClass(/active/);
  await expect(page.locator('[data-search-scope="book"]')).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // Search keyword located only in chapter 3: must not auto-jump away from chapter 1.
  await page.locator("#find-text").fill("phenomenology");
  const items = page.locator("#find-results .search-result-item");
  await expect(items).toHaveCount(2);
  await expect(page.locator(".reader")).toHaveAttribute(
    "data-document-id",
    String(docIds[0]),
  );
  await expect(items.first().locator(".search-heading-badge")).toHaveText("标题");
  await expect(page.locator("#find-count")).toContainText("2 处");

  // Clicking result jumps to chapter 3, highlights the match, and offers ↩ 回到刚才.
  await items.first().click();
  await expect(page.locator(".reader")).toHaveAttribute(
    "data-document-id",
    String(docIds[2]),
  );
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  await expect(page.locator("#article")).toContainText(/Phenomenology[\s\S]*Milestone/);
  await expect(page.locator("#article .search-hit").first()).toBeVisible();
  await expect(page.locator("#reading-return")).toBeVisible();

  // Cmd/Ctrl+F opens search directly from reading view and restores last query.
  await page.keyboard.press("ControlOrMeta+f");
  await expect(page.locator("#find-text")).toHaveValue("phenomenology");
  await expect(items).toHaveCount(2);
  await expect(items.first().locator(".search-current-badge")).toHaveText("当前");

  // Headings-only filter narrows results to the heading hit.
  await page.locator("#find-headings-only").check();
  await expect(items).toHaveCount(1);
  await expect(items.first().locator(".search-heading-badge")).toHaveText("标题");

  // Switching to current-document scope searches only within chapter 3.
  await page.locator('[data-search-scope="current"]').click();
  await expect(page.locator('[data-search-scope="current"]')).toHaveClass(/active/);
  await expect(page.locator("#find-headings-wrap")).toBeHidden();
  await page.locator("#find-text").fill("perception");
  await expect(page.locator("#find-count")).toHaveText("1 / 1 处");
  await expect(items).toHaveCount(0);

  // Close search and click ↩ 回到刚才 -> returns cleanly to chapter 1.
  await page.keyboard.press("Escape");
  await page.locator("#reading-return").click();
  await expect(page.locator(".reader")).toHaveAttribute(
    "data-document-id",
    String(docIds[0]),
  );
  await expect(page.locator("#reading-return")).toBeHidden();
});

test("return pill auto-dismisses after continuing to read 3 pages or when expired", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 800, height: 560 });
  const filler = Array.from(
    { length: 28 },
    (_, i) => `Paragraph ${i + 1}: Steady observation deepens our grasp of every chapter and sentence.`,
  ).join("\n\n");
  const doc = await (
    await request.post("/api/documents", {
      data: {
        title: "Return Auto Dismiss",
        text: `Opening page marker alpha.\n\n${filler}\n\nTarget passage omega landmark near the end.`,
      },
    })
  ).json();

  await read(page, doc.id);
  expect(await pageCount(page)).toBeGreaterThanOrEqual(5);

  // Jump from page 0 toward the late target via single-doc search -> shows ↩ 回到刚才.
  await tools(page, "search");
  await page.locator("#find-text").fill("omega");
  await expect(page.locator("#reading-return")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(page.locator("#reader-chrome")).toBeHidden();

  // Click ↩ 回到刚才, then search mid-book passage -> turn 3 pages forward -> auto-clears on 3rd turn.
  await page.locator("#reading-return").click();
  await expect(page.locator("#reading-return")).toBeHidden();
  await goPage(page, 0);
  await tools(page, "search");
  await page.locator("#find-text").fill("Paragraph 4:");
  await expect(page.locator("#reading-return")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(page.locator("#reader-chrome")).toBeHidden();

  // 1st and 2nd page turns keep the return pill visible; 3rd turn auto-dismisses it.
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#reading-return")).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#reading-return")).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#reading-return")).toBeHidden();

  // Expired TTL entry in localStorage is cleared cleanly on reload.
  await page.evaluate((id) => {
    localStorage.setItem(
      `wr2:jump-return:doc:${id}`,
      JSON.stringify({
        doc_id: id,
        anchor: { block_id: "b1", start: 0 },
        label: "回到刚才",
        expiresAt: Date.now() - 1000,
        turns: 0,
        armed: true,
      }),
    );
  }, doc.id);
  await page.reload();
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  await expect(page.locator("#reading-return")).toBeHidden();
});
