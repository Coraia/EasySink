import { test, expect } from "@playwright/test";

const MOCK_PG_CSV = [
  "Text#,Type,Issued,Title,Language,Authors,Subjects,LoCC,Bookshelves",
  '1342,Text,1998-06-01,"Pride and Prejudice",en,"Austen, Jane, 1775-1817","England -- Fiction",PR,"Best Books"',
  '902,Text,1997-05-01,"The Happy Prince, and Other Tales",en,"Wilde, Oscar, 1854-1900","Fairy tales",PR,"Children"',
].join("\n");

test("Gutenberg offline catalog searches locally, requires explicit confirm, and shows neutral empty copy (#138 A2)", async ({
  page,
  request,
}) => {
  // Clean any leftover books in isolated test server.
  const existing = await (await request.get("/api/library/books")).json();
  for (const b of existing) {
    await request.delete(`/api/library/books/${b.id}`);
  }

  // Seed offline catalog via local CSV upload (zero external network calls).
  const syncRes = await request.post("/api/public-domain/gutenberg/sync", {
    multipart: {
      file: {
        name: "pg_catalog.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(MOCK_PG_CSV, "utf-8"),
      },
    },
  });
  expect(syncRes.ok()).toBeTruthy();

  // Track any attempt to call /import — searching must NEVER auto-download.
  let importCalls = 0;
  await page.route("**/api/public-domain/gutenberg/import", async (route) => {
    importCalls += 1;
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ detail: "mock-intercepted-import" }),
    });
  });

  await page.goto("/#/library");
  await page.getByRole("button", { name: "＋ 添加阅读" }).click();

  // Public-domain search panel starts collapsed inside the unified import dialog.
  const pdPanel = page.locator("#gutenberg-import-panel");
  await expect(pdPanel).toBeVisible();
  await expect(pdPanel).not.toHaveAttribute("open", "");
  await pdPanel.locator("summary").click();

  await expect(pdPanel.locator(".gutenberg-status-line")).toContainText("共 2 本公版文本书");
  await pdPanel.locator(".gutenberg-query").fill("Pride and Prejudice");
  await pdPanel.locator(".gutenberg-search-btn").click();

  const candidate = pdPanel.locator('.gutenberg-candidate[data-gutenberg-id="1342"]');
  await expect(candidate).toBeVisible();
  await expect(candidate).toContainText("Austen, Jane");
  await expect(candidate).toContainText("Project Gutenberg #1342");
  await expect(candidate.locator('a[href="https://www.gutenberg.org/ebooks/1342"]')).toBeVisible();
  expect(importCalls).toBe(0);

  // Empty search shows exact neutral message "公版库未找到" + Standard Ebooks external link.
  await pdPanel.locator(".gutenberg-query").fill("Nonexistent Unmatched Title XYZ");
  await pdPanel.locator(".gutenberg-search-btn").click();
  await expect(pdPanel.locator(".gutenberg-empty")).toContainText("公版库未找到");
  await expect(pdPanel.locator('.gutenberg-empty a[href*="standardebooks.org"]')).toBeVisible();
  expect(importCalls).toBe(0);

  // Close dialog and verify unbound external book page auto-searches offline catalog with bind action.
  await page.getByRole("button", { name: "关闭" }).click();
  const ext = await (
    await request.post("/api/external/import", {
      data: {
        books: [
          {
            title: "The Happy Prince",
            author: "Oscar Wilde",
            language: "en",
            highlights: [
              {
                uid: "a2-ui-1",
                chapter_title: "Ch 1",
                quote: "High above the city stood the statue of the Happy Prince.",
              },
            ],
          },
        ],
      },
    })
  ).json();
  const extBookId = ext.books[0].book_id;

  await page.goto(`/#/book/${extBookId}`);
  const bindCandidate = page.locator('#external-gutenberg-slot .gutenberg-candidate[data-gutenberg-id="902"]');
  await expect(bindCandidate).toBeVisible();
  await expect(bindCandidate.locator(".gutenberg-import-btn")).toHaveText("下载并关联导入");
  expect(importCalls).toBe(0);

  // Clicking the explicit confirm button triggers exactly one import call.
  await bindCandidate.locator(".gutenberg-import-btn").click();
  await expect(page.locator("#external-gutenberg-slot .gutenberg-feedback")).toContainText(
    "mock-intercepted-import",
  );
  expect(importCalls).toBe(1);

  await request.delete(`/api/library/books/${extBookId}`);
});
