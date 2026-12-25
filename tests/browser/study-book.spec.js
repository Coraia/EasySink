import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { enableAll } from "./reader-helpers.js";

async function setPlugin(request, id, enabled) {
  const res = await request.patch(`/api/plugins/${id}`, {
    data: { enabled },
  });
  expect(res.ok()).toBeTruthy();
}

async function createDoc(request, title, text) {
  const res = await request.post("/api/documents", {
    data: { title, text },
  });
  expect(res.ok()).toBeTruthy();
  const created = await res.json();
  const full = await (
    await request.get(`/api/documents/${created.id}?compact=true`)
  ).json();
  return full;
}

async function saveCollection(request, doc, kind, quote, explanationText = "") {
  const block = doc.blocks[0];
  const start = block.text.indexOf(quote);
  expect(start).toBeGreaterThanOrEqual(0);
  const res = await request.post("/api/collections", {
    data: {
      doc_id: doc.id,
      kind,
      anchor: {
        version: doc.content_version,
        block_id: block.id,
        start,
        end: start + quote.length,
        quote,
      },
      explanation: explanationText
        ? { text: explanationText, source: "dictionary", kind: "dictionary" }
        : undefined,
    },
  });
  expect(res.ok()).toBeTruthy();
  return await res.json();
}

test.describe("Book-within-a-Book Phase 1 Shell & A1-A6", () => {
  test.beforeEach(async ({ request }) => {
    await enableAll(request);
  });

  test("double-page shell, 5+1 horizontal tabs, theme cycle, and zero idle animations", async ({
    request,
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await createDoc(
      request,
      "Quiet Reading Study",
      "Reading slowly lets ideas settle into memory without haste.\n\nA quiet room turns a single paragraph into an afternoon.",
    );

    await page.goto("/#/");
    await expect(page.locator("aside.sidebar")).toHaveCount(0);
    await expect(page.locator(".study-book")).toBeVisible();
    await expect(page.locator(".study-page-left")).toBeVisible();
    await expect(page.locator(".study-page-right")).toBeVisible();

    // Static rest: zero running animations before interaction
    const runningAnims = await page.evaluate(
      () =>
        document
          .getAnimations()
          .filter((a) => a.playState === "running").length,
    );
    expect(runningAnims).toBe(0);

    // 5 adult tabs + 1 children tab, all horizontal writing mode
    const tabs = page.locator(".study-tabs .study-tab");
    await expect(tabs).toHaveCount(6);
    const tabInfo = await tabs.evaluateAll((els) =>
      els.map((el) => ({
        // The handset-only label span is hidden on desktop; read the
        // visible label only.
        text: [
          ...el.querySelectorAll(".study-tab-label"),
        ].filter((l) => getComputedStyle(l).display !== "none")[0]?.textContent.trim() ?? "",
        href: el.getAttribute("href"),
        writingMode: getComputedStyle(el).writingMode,
      })),
    );
    expect(tabInfo.map((t) => t.text)).toEqual([
      "此刻",
      "书架",
      "批注",
      "词汇",
      "记录",
      "绘本",
    ]);
    for (const t of tabInfo) {
      expect(t.writingMode).toBe("horizontal-tb");
    }

    // Theme cycle: paper -> sepia -> night -> paper
    await expect(page.locator("html")).toHaveAttribute("data-theme", "paper");
    await page.locator("#study-theme-cycle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "sepia");
    await page.locator("#study-theme-cycle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "night");
    await page.locator("#study-theme-cycle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "paper");
  });

  test("A1 reading-now works with #185 contract, old-backend 404 fallback, and surfaces 500 visibly", async ({
    request,
    page,
  }) => {
    const doc1 = await createDoc(
      request,
      "First Study Essay",
      "The first essay opens with clarity and measured cadence.\n\nSecond paragraph continues the reflection.",
    );
    const doc2 = await createDoc(
      request,
      "Second Study Essay",
      "The second essay explores memory and disciplined attention.\n\nEach sentence builds on the last.",
    );

    // 1) Upgraded #185 contract via route interception (includes zero-based book chapter_index)
    await page.route("**/api/progress/reading-now*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items: [
            {
              item_type: "book",
              book_id: 77,
              doc_id: doc1.id,
              title: doc1.title,
              author: "Author One",
              source: "epub",
              chapter_index: 0,
              chapter_count: 4,
              chapter_title: "",
              scroll_ratio: 0.42,
              book_percent: 11,
              snippet: "The first essay opens with clarity",
              updated_at: "2026-12-11T04:00:00Z",
            },
            {
              item_type: "book",
              book_id: 78,
              doc_id: doc2.id,
              title: doc2.title,
              author: "Author Two",
              source: "epub",
              chapter_index: 2,
              chapter_count: 4,
              chapter_title: "Part Three",
              scroll_ratio: 0.15,
              book_percent: 54,
              snippet: "The second essay explores memory",
              updated_at: "2026-12-11T03:00:00Z",
            },
          ],
          total_reading: 2,
        }),
      });
    });

    await page.goto("/#/");
    await expect(page.locator("#now-reading-list .now-row")).toHaveCount(2);
    // Zero-based chapter_index: 0 renders as 1-based Chapter 1 / 第 1 / 4 章, and 2 renders as 第 3 / 4 章
    await expect(page.locator(".study-page-left")).toContainText(
      `${doc1.title} · Chapter 1`,
    );
    await expect(
      page.locator(`.now-row[data-preview-doc="${doc1.id}"] .now-row-meta`),
    ).toContainText("第 1 / 4 章");
    await expect(
      page.locator(`.now-row[data-preview-doc="${doc2.id}"] .now-row-meta`),
    ).toContainText("第 3 / 4 章");

    // Clicking second row updates left-page preview
    await page.locator(`.now-row[data-preview-doc="${doc2.id}"]`).click();
    await expect(page.locator(".study-page-left")).toContainText(doc2.title);

    // 2) Old backend (404 on /api/progress/reading-now) degrades honestly using old APIs
    // Import a real multi-chapter EPUB and set progress on a real chapter to verify zero-based idx -> 1-based display
    const epubBuffer = execFileSync(".venv/bin/python", [
      "tests/browser/epub_fixtures.py",
      "timeline-plain",
    ]);
    const importRes = await request.post("/api/import", {
      multipart: {
        file: {
          name: "study-chapters.epub",
          mimeType: "application/epub+zip",
          buffer: epubBuffer,
        },
      },
    });
    expect(importRes.ok()).toBeTruthy();
    const importedBook = await importRes.json();
    const bookDetail = await (
      await request.get(`/api/library/books/${importedBook.book_id}`)
    ).json();
    const targetChapter =
      bookDetail.chapters[2] || bookDetail.chapters[0];
    const chapProg = await request.put(
      `/api/documents/${targetChapter.doc_id}/progress`,
      { data: { scroll_ratio: 0.4 } },
    );
    expect(chapProg.ok()).toBeTruthy();
    // Ensure a second item also has progress so A1 renders the multi-book list even when this spec runs standalone
    const doc1Prog = await request.put(`/api/documents/${doc1.id}/progress`, {
      data: { scroll_ratio: 0.25 },
    });
    expect(doc1Prog.ok()).toBeTruthy();

    await page.unroute("**/api/progress/reading-now*");
    await page.route("**/api/progress/reading-now*", async (route) => {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ detail: "Not Found" }),
      });
    });
    await page.reload();
    await expect(page.locator(".study-book")).toBeVisible();
    await expect(
      page.locator(`.now-row[data-preview-doc="${targetChapter.doc_id}"] .now-row-meta`),
    ).toContainText(
      `第 ${(targetChapter.idx ?? 0) + 1} / ${bookDetail.chapters.length} 章`,
    );

    // 3) 500 error MUST fail visibly (never silently swallowed)
    await page.unroute("**/api/progress/reading-now*");
    await page.route("**/api/progress/reading-now*", async (route) => {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ detail: "Internal server error" }),
      });
    });
    await page.reload();
    await expect(
      page.locator(".error-box, .notice.error, #retry-page").first(),
    ).toBeVisible();

    // 4) A failing opening excerpt stays local: the spread and tabs still render
    await page.unroute("**/api/progress/reading-now*");
    await page.route("**/api/documents/*/progress/excerpt", async (route) => {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ detail: "excerpt unavailable" }),
      });
    });
    await page.reload();
    await expect(page.locator(".study-tabs")).toBeVisible();
    await expect(page.locator(".study-page-left .notice.error")).toBeVisible();
    await page.unroute("**/api/documents/*/progress/excerpt");

    // 5) A failing optional resurface stays inside its own card
    await page.route("**/api/collections/resurface*", async (route) => {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ detail: "resurface unavailable" }),
      });
    });
    await page.reload();
    await expect(page.locator(".study-book")).toBeVisible();
    await expect(page.locator(".now-resurface .notice.error")).toBeVisible();
    await page.unroute("**/api/collections/resurface*");
  });

  test("A1 single reading book keeps the reading list on the right page", async ({
    request,
    page,
  }) => {
    const doc = await createDoc(
      request,
      "Single Reading Book",
      "The excerpt stays on the left page while the right page lists it.",
    );
    await page.route("**/api/progress/reading-now*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items: [
            {
              item_type: "article",
              book_id: null,
              doc_id: doc.id,
              title: doc.title,
              author: "",
              source: "text",
              chapter_index: null,
              chapter_count: null,
              chapter_title: "",
              scroll_ratio: 0.2,
              book_percent: 20,
              snippet: "The excerpt stays on the left page.",
              updated_at: "2026-12-11T05:00:00Z",
            },
          ],
          total_reading: 1,
        }),
      });
    });
    const sideRequests = [];
    page.on("request", (req) => {
      const url = req.url();
      if (/\/api\/notes\?doc_id=|\/api\/library\/books\/\d+/.test(url)) sideRequests.push(url);
    });

    await page.goto("/#/");
    await expect(page.locator(".study-page-left")).toContainText(
      "The excerpt stays on the left page",
    );
    const right = page.locator(".study-page-right");
    await expect(right.locator(".study-page-kicker").first()).toHaveText("在读");
    await expect(right.locator(".now-row")).toHaveCount(1);
    await expect(right.locator(`.now-row[data-preview-doc="${doc.id}"]`)).toBeVisible();
    await expect(right.locator(".now-single-hint")).toContainText("从顶栏 ＋ 放入下一本书");
    await expect(right).not.toContainText("章节简目");
    expect(sideRequests).toEqual([]);
  });

  test("empty library keeps all six tabs, each with a quiet page and the first import", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const json = (body) => (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) })
        : route.fallback();
    await page.route("**/api/documents", json([]));
    await page.route("**/api/library/books", json([]));
    await page.route("**/api/progress/reading-now*", json({ items: [], total_reading: 0 }));
    await page.route(/\/api\/collections\?/, json({ items: [], total: 0, week_new_count: 0 }));
    await page.route("**/api/notes", json([]));
    await page.route("**/api/bookmarks", json([]));
    await page.route(/\/api\/stats\/summary\?/, json({ period_seconds: 0, daily: [], top_books: [] }));

    await page.goto("/#/");
    await expect(page.locator("#welcome-import")).toBeVisible();
    await expect(page.locator(".study-tabs .study-tab")).toHaveCount(6);

    for (const [tab, kicker] of [
      ["catalog", "书架"],
      ["notes", "批注"],
      ["vocabulary", "词汇"],
      ["records", "阅读记录"],
    ]) {
      await page.locator(`[data-study-tab="${tab}"]`).click();
      await expect(page.locator(`.study-stage[data-study-view="${tab}"]`)).toBeVisible();
      await expect(page.locator(".study-tabs .study-tab")).toHaveCount(6);
      await expect(page.locator(".study-page-left .study-page-kicker")).toHaveText(kicker);
      await expect(page.locator(".study-page-right [data-study-import]")).toBeVisible();
    }

    // Each tab switch turns the pages, then the spread rests with nothing left running.
    await expect(page.locator(".study-turn-layer")).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => document.getAnimations().length))
      .toBe(0);

    await page.locator(".study-page-right [data-study-import]").click();
    await expect(page.locator("#dialog")).toContainText("把内容放进来");
  });

  test("tab switches turn the page and leave no running animation behind", async ({
    request,
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await createDoc(request, "Page Turn Study", "A page turns over onto the next view.");
    await page.goto("/#/");
    await expect(page.locator(".study-book")).toBeVisible();
    await page.locator('[data-study-tab="catalog"]').click();
    await expect(page.locator(".study-turn-layer")).toHaveCount(1);
    await expect(page.locator('.study-stage[data-study-view="catalog"]')).toBeVisible();
    await expect(page.locator(".study-turn-layer")).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => document.getAnimations().length))
      .toBe(0);
  });

  test("tab switches do not animate under reduced motion", async ({ request, page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await createDoc(request, "Reduced Motion Study", "Pages swap without turning.");
    await page.goto("/#/");
    await expect(page.locator(".study-book")).toBeVisible();
    await page.locator('[data-study-tab="catalog"]').click();
    await expect(page.locator('.study-stage[data-study-view="catalog"]')).toBeVisible();
    await expect(page.locator(".study-turn-layer")).toHaveCount(0);
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
  });
  test("A2 catalog has mutually exclusive sections, independent numbering, search, and no whole-page scroll", async ({
    request,
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const unreadDoc = await createDoc(
      request,
      "Alpha Unread Essay",
      "Unread content for catalog verification.",
    );
    const readingDoc = await createDoc(
      request,
      "Beta Reading Essay",
      "Currently reading content for catalog verification.",
    );
    // Give readingDoc progress so it appears in "在读"
    const progRes = await request.put(`/api/documents/${readingDoc.id}/progress`, {
      data: { scroll_ratio: 0.35 },
    });
    expect(progRes.ok()).toBeTruthy();

    await page.goto("/#/library");
    await expect(page.locator(".study-book")).toBeVisible();
    await expect(page.locator('[data-catalog-part="reading"]').first()).toBeVisible();
    await expect(page.locator('[data-catalog-part="unread"]').first()).toBeVisible();
    await expect(page.locator("#catalog-search")).toHaveAttribute("placeholder", "检索书架…");
    for (const [width, height] of [[960, 640], [1280, 800], [1440, 900]]) {
      await page.setViewportSize({ width, height });
      await expect(page.locator('[data-az="Z"]')).toBeInViewport({ ratio: 0.99 });
      await expect(page.locator('[data-az="#"]')).toBeInViewport({ ratio: 0.99 });
    }

    // Independent numbering starts at 1. in each part
    await expect(
      page.locator('.catalog-entry[data-catalog-state="reading"] .catalog-entry-num').first(),
    ).toHaveText("1.");
    await expect(
      page.locator('.catalog-entry[data-catalog-state="unread"] .catalog-entry-num').first(),
    ).toHaveText("1.");

    // Mutually exclusive: readingDoc is ONLY in reading, unreadDoc is ONLY in unread
    await expect(
      page.locator(
        `a.catalog-entry[data-catalog-state="reading"][href="#/read/${readingDoc.id}"]`,
      ),
    ).toHaveCount(1);
    await expect(
      page.locator(
        `a.catalog-entry[data-catalog-state="unread"][href="#/read/${readingDoc.id}"]`,
      ),
    ).toHaveCount(0);
    await expect(
      page.locator(
        `a.catalog-entry[data-catalog-state="unread"][href="#/read/${unreadDoc.id}"]`,
      ),
    ).toHaveCount(1);

    // Search filters catalog
    await page.locator("#shelf-search").fill("Alpha Unread");
    await expect(
      page.locator(`a.catalog-entry[href="#/read/${unreadDoc.id}"]`),
    ).toHaveCount(1);
    await expect(
      page.locator(`a.catalog-entry[href="#/read/${readingDoc.id}"]`),
    ).toHaveCount(0);
    await page.locator("#shelf-search").fill("");

    // Chromium commits IME text via compositionend with no final input event.
    await page.locator("#catalog-search").click();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", {
      text: "Alpha",
      selectionStart: 5,
      selectionEnd: 5,
    });
    await cdp.send("Input.insertText", { text: "Alpha" });
    await expect(
      page.locator(`a.catalog-entry[href="#/read/${unreadDoc.id}"]`),
    ).toHaveCount(1);
    await expect(
      page.locator(`a.catalog-entry[href="#/read/${readingDoc.id}"]`),
    ).toHaveCount(0);

    // Desktop rest viewport: no whole-page vertical overflow
    const overflow = await page.evaluate(
      () => document.documentElement.scrollHeight - window.innerHeight,
    );
    expect(overflow).toBeLessThanOrEqual(4);
  });

  test("A3 notes excludes words and honors #/bookmarks and #/collections compatibility routes", async ({
    request,
    page,
  }) => {
    const doc = await createDoc(
      request,
      "Notes Separation Test",
      "A careful sentence worth excerpting while studying ephemera and clarity.",
    );
    await saveCollection(
      request,
      doc,
      "excerpt",
      "A careful sentence worth excerpting",
    );
    const wordRes = await saveCollection(
      request,
      doc,
      "word",
      "ephemera",
      "short-lived things",
    );
    const wordRec = wordRes.item || wordRes;
    const patchRes = await request.patch(`/api/collections/${wordRec.id}`, {
      data: { my_meaning: "短暂的事物", expected_revision: wordRec.revision },
    });
    expect(patchRes.ok()).toBeTruthy();

    await page.goto("/#/notes");
    await page.locator(`[data-notes-book="doc:${doc.id}"]`).click();
    await expect(page.locator(".notes-quote-box").first()).toContainText(
      "A careful sentence worth excerpting",
    );
    await expect(page.locator(".study-book")).not.toContainText("短暂的事物");

    // A3 manage dialog opens instead of throwing on the selection scope.
    await page.getByRole("button", { name: "资料管理 ⋯" }).click();
    await expect(page.locator(".collections-dialog")).toBeVisible();
    await page.locator(".collections-dialog [data-close]").click();
    await expect(page.locator(".collections-dialog")).toHaveCount(0);

    // Compatibility route: #/bookmarks opens with bookmark filter active
    await page.goto("/#/bookmarks");
    await expect(
      page.locator('.notes-filter-btn[data-notes-filter="bookmark"].is-active'),
    ).toBeVisible();

    // Compatibility route: #/collections?kind=word routes to A4 词汇
    await page.goto("/#/collections?kind=word");
    await expect(page.locator(`[data-word-id="${wordRec.id}"] .vocab-word`)).toHaveText("ephemera");
  });

  test("A3 gathers every chapter of a book under one heading", async ({ request, page }) => {
    const book = await (
      await request.post("/api/library/books", {
        data: { title: "Grouped Tales", author: "A. Writer", source: "epub" },
      })
    ).json();
    const chapters = [];
    for (const [title, text] of [
      ["First Tale", "The first tale begins beside a quiet river at dawn."],
      ["Second Tale", "The second tale ends on a hill above the sleeping town."],
    ]) {
      const doc = await createDoc(request, title, text);
      expect(
        (await request.post(`/api/library/books/${book.id}/adopt/${doc.id}`)).ok(),
      ).toBeTruthy();
      chapters.push(doc);
    }
    await saveCollection(request, chapters[0], "excerpt", "beside a quiet river");
    expect(
      (await request.post("/api/notes", { data: { doc_id: chapters[1].id, body: "山丘上的结尾" } })).ok(),
    ).toBeTruthy();

    await page.goto("/#/notes");
    const summary = page.locator(`[data-notes-book="book:${book.id}"]`);
    await expect(summary).toContainText("共 2 条");
    await expect(page.locator(".notes-entry")).toHaveCount(0);
    await summary.click();
    const heads = page.locator(".study-page-left .notes-book-head", { hasText: "Grouped Tales" });
    await expect(heads).toHaveCount(1);
    await expect(heads).toContainText("共 2 条");
    await expect(page.locator(".study-book")).not.toContainText("Grouped Tales · First Tale");
    await page.getByRole("button", { name: /^笔记/ }).click();
    await expect(heads).toContainText("共 1 条");
    await expect(page.locator(".notes-entry")).toContainText("山丘上的结尾");
    await page.locator(".notes-entry").hover();
    await page.locator("[data-delete-uid]").click();
    await expect(page.locator(".notes-book-head")).toContainText("共 0 条");
    await page.locator("[data-notes-back]").click();
    await expect(summary).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^笔记/ })).toHaveClass(/is-active/);
    await page.getByRole("button", { name: /^摘录划线/ }).click();
    await expect(summary).toContainText("共 1 条");
    await summary.click();
    await expect(page.locator(".notes-entry")).toContainText("beside a quiet river");
    await page.locator("[data-jump-uid]").click();
    await expect(page).toHaveURL(new RegExp(`/read/${chapters[0].id}$`));
  });
  test("A4 vocabulary shows honest old-backend degradation and #185 mastery toggle (true/false only)", async ({
    request,
    page,
  }) => {
    const doc = await createDoc(
      request,
      "Vocabulary Study Doc",
      "Serendipity often rewards patient inquiry and careful reading.",
    );
    const wordRes = await saveCollection(
      request,
      doc,
      "word",
      "Serendipity",
      "fortunate discovery by chance",
    );
    const wordRec = wordRes.item || wordRes;
    const patchRes = await request.patch(`/api/collections/${wordRec.id}`, {
      data: {
        my_meaning: "意外发现珍奇事物的运气",
        expected_revision: wordRec.revision,
      },
    });
    expect(patchRes.ok()).toBeTruthy();

    // 1) Old backend (explicitly strip #185 additive fields understood / week_new_count) -> explicit "待后端升级"
    await page.route("**/api/collections?*", async (route) => {
      if (!route.request().url().includes("kind=word")) {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      const body = await response.json();
      delete body.week_new_count;
      if (Array.isArray(body.items)) {
        body.items = body.items.map(({ understood: _u, ...rest }) => rest);
      }
      await route.fulfill({
        response,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    });

    await page.goto("/#/vocabulary");
    const saved = page.locator(`[data-word-id="${wordRec.id}"]`);
    await expect(saved.locator(".vocab-word")).toContainText(
      "Serendipity",
    );
    await expect(saved.locator(".vocab-meaning")).toContainText(
      "意外发现珍奇事物的运气",
    );
    await expect(page.locator("[data-mastery-degraded]").first()).toContainText(
      "待后端升级",
    );
    await expect(page.locator("[data-vocab-counts]")).not.toContainText(
      "本周新增",
    );

    // 2) Upgraded #185 contract via route interception
    await page.unroute("**/api/collections?*");
    const feedbackPayloads = [];
    await page.route("**/api/collections?*", async (route) => {
      if (route.request().url().includes("kind=word")) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            items: [
              {
                id: 901,
                kind: "word",
                doc_id: doc.id,
                book_title: doc.title,
                title: doc.title,
                quote: "Serendipity",
                my_meaning: "意外发现珍奇事物的运气",
                explanation: { text: "contextual explanation" },
                anchor: {
                  version: doc.content_version,
                  block_id: doc.blocks[0].id,
                  start: 0,
                  end: 11,
                  quote: "Serendipity",
                },
                understood: null,
                created_at: "2026-12-11T02:00:00Z",
              },
            ],
            total: 1,
            week_new_count: 3,
          }),
        });
      } else {
        await route.continue();
      }
    });
    await page.route("**/api/collections/feedback", async (route) => {
      feedbackPayloads.push(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
    });

    await page.reload();
    await expect(page.locator("[data-vocab-counts]")).toContainText("本周新增 3");
    const toggleBtn = page.locator("[data-toggle-word]").first();
    await expect(toggleBtn).toHaveAttribute("aria-pressed", "false");
    await expect(toggleBtn).toContainText("未反馈");
    await toggleBtn.click();
    await expect.poll(() => feedbackPayloads.length).toBe(1);
    expect(feedbackPayloads[0].understood).toBe(true);
    expect(typeof feedbackPayloads[0].understood).toBe("boolean");
    await expect(page.locator("[data-toggle-word]").first()).toContainText(
      "已掌握",
    );
  });

  test("light review persists separate feedback for the same word and never writes on skip", async ({ page, request }) => {
    const ids = [];
    for (const text of ["A bank beside a river.", "The bank lends money.", "Read a book today."]) {
      const doc = await createDoc(request, text, text);
      const saved = await saveCollection(request, doc, "word", text.includes("bank") ? "bank" : "book");
      ids.push(saved.item.id);
    }
    await page.route("**/api/collections?kind=word*", async route => {
      const response = await route.fetch();
      const data = await response.json();
      const items = data.items.filter(item => ids.includes(item.id));
      await route.fulfill({ response, json: { ...data, items, total: items.length } });
    });
    const writes = [];
    page.on("request", req => {
      if (req.url().endsWith("/collections/feedback")) writes.push(req.postDataJSON());
    });
    await page.goto("/#/vocabulary");
    await expect(page.locator(".vocab-word")).toHaveText(["bank", "bank", "book"]);
    await expect(page.locator(".vocab-phonetic").first()).toHaveText(/^\/.+\/$/);
    await expect(page.locator(".vocab-meaning").first()).toContainText("本地词典");
    await expect(page.locator("[data-pending]")).toHaveText("待重温 3");
    await expect(page.locator("[data-vocab-export=tsv]")).toHaveAttribute(
      "href",
      "/api/export/glossary.tsv",
    );
    await expect(page.locator("[data-vocab-export=csv]")).toHaveAttribute(
      "href",
      "/api/export/glossary.csv",
    );
    await page.locator("[data-pending]").click();
    await page.locator("[data-review-start]").click();
    await expect(page.locator(".vocab-context")).toContainText("lends money");
    await page.locator("[data-feedback=true]").click();
    await expect(page.locator(".vocab-context")).toContainText("beside a river");
    await page.locator("[data-feedback=false]").click();
    await expect(page.locator(".vocab-word")).toHaveText("book");
    await page.locator("[data-skip]").click();
    await expect(page.locator(".vocab-review")).toContainText("本轮重温结束");
    await page.locator("[data-review-end]").click();
    await expect(page.locator(".vocab-word")).toHaveText(["bank", "book"]);
    await page.reload();
    await expect(page.locator("[data-pending]")).toHaveText("待重温 2");
    await expect(page.locator("[data-toggle-word]")).toHaveText([/已掌握/, /待巩固/, /未反馈/]);
    expect(writes.map(w => w.understood)).toEqual([true, false]);
    const exportResp = await request.get("/api/export/glossary.tsv");
    expect(exportResp.ok()).toBeTruthy();
    const exportText = await exportResp.text();
    expect(exportText).toContain("word\tphonetic\tmeaning\tcontext_sentence\tsource\tstatus");
    expect(exportText).toContain("bank\t");
    await request.patch("/api/plugins/export", { data: { enabled: false } });
    try {
      await page.reload();
      await expect(page.locator("[data-vocab-export=tsv]")).toHaveCount(0);
    } finally {
      await request.patch("/api/plugins/export", { data: { enabled: true } });
    }
    await page.locator(".vocab-source-btn").first().click();
    await expect(page.locator(".reader")).toHaveAttribute("data-document-id", String(writes[0].doc_id));
  });

  test("A5 records degrades honestly on 404 (no fake zero), renders #185 summary, and surfaces 500", async ({
    page,
  }) => {
    // 1) Old backend 404 -> explicit "后端升级后可用", never fake 0 分钟
    await page.route("**/api/stats/summary*", async (route) => {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ detail: "Not Found" }),
      });
    });
    await page.goto("/#/records");
    await expect(page.locator("[data-stats-degraded]")).toContainText(
      "后端升级后可用",
    );
    await expect(page.locator("[data-records-period]")).toHaveCount(0);

    // 2) Upgraded #185 summary
    await page.unroute("**/api/stats/summary*");
    await page.route("**/api/stats/summary*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          days: 7,
          space: "standard",
          today_seconds: 1800,
          period_seconds: 5400,
          daily: [
            { date: "2026-12-05", seconds: 600 },
            { date: "2026-12-06", seconds: 900 },
            { date: "2026-12-07", seconds: 0 },
            { date: "2026-12-08", seconds: 1200 },
            { date: "2026-12-09", seconds: 300 },
            { date: "2026-12-10", seconds: 600 },
            { date: "2026-12-11", seconds: 1800 },
          ],
          top_books: [
            {
              item_type: "article",
              book_id: null,
              doc_id: 1,
              title: "Focused Reading",
              seconds: 3600,
              quote: "Attention is the rarest form of generosity.",
            },
          ],
        }),
      });
    });
    await page.reload();
    // The rolling response starts Saturday. Only Monday through Friday belong to this week.
    await expect(page.locator("[data-records-period]")).toContainText("1 小时 5 分");
    await expect(page.locator(".records-bar-col")).toHaveCount(7);
    await expect(page.locator(".records-bar-label")).toHaveText(["一", "二", "三", "四", "五", "六", "日"]);
    await expect(page.locator(".records-bar-col").first()).toHaveAttribute("title", /2026-12-07/);
    await expect(page.locator(".records-bar-fill")).toHaveCount(5);
    await expect(page.locator(".records-top-row")).toContainText("Focused Reading");

    // 3) 500 surfaces explicit error
    await page.unroute("**/api/stats/summary*");
    await page.route("**/api/stats/summary*", async (route) => {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ detail: "Stats failure" }),
      });
    });
    await page.reload();
    await expect(page.locator("[data-records-error]")).toBeVisible();
  });

  test("A6 children space hides adult tabs, degrades honestly on 404, shows #185 badge, and parent exit works", async ({
    page,
  }) => {
    // Old backend 404 -> hides today reading badge (never fake 0 分钟)
    await page.route("**/api/stats/summary*", async (route) => {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ detail: "Not Found" }),
      });
    });
    await page.goto("/#/children");
    await expect(page.locator(".children-shelf")).toBeVisible();
    await expect(page.locator(".study-tabs")).toHaveCount(0);
    await expect(page.locator("[data-children-today-badge]")).toHaveCount(0);

    // Upgraded #185 summary -> displays real minutes
    await page.unroute("**/api/stats/summary*");
    await page.route("**/api/stats/summary*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          days: 1,
          space: "children",
          today_seconds: 120,
          period_seconds: 120,
          daily: [{ date: "2026-12-11", seconds: 120 }],
          top_books: [],
        }),
      });
    });
    await page.reload();
    await expect(page.locator("[data-children-today-badge]")).toContainText(
      "今天一起读了 2 分钟",
    );

    // Parent confirmation dialog returns to adult study via keyboard Enter
    await page.locator("#cs-parent").click();
    const returnBtn = page.locator("#cs-parent-return");
    await expect(returnBtn).toBeVisible();
    await returnBtn.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".study-book")).toBeVisible();
  });

  test("reading heartbeat flushes POST /api/stats/heartbeat on picturebook exit", async ({
    page,
  }) => {
    const heartbeats = [];
    await page.route("**/api/stats/heartbeat", async (route) => {
      heartbeats.push(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
    });

    await page.goto("/#/children");
    await page.locator(".cs-spread [data-children-open]").first().click();
    await expect(
      page.getByRole("region", { name: "小王子的动态绘本阅读" }),
    ).toBeVisible({ timeout: 15000 });
    // Stay >= 1.2s so elapsed >= 1s before leaving
    await page.waitForTimeout(1300);
    await page.goto("/#/children");
    await expect
      .poll(() => heartbeats.length, { timeout: 5000 })
      .toBeGreaterThanOrEqual(1);
    expect(heartbeats[0].seconds).toBeGreaterThanOrEqual(1);
  });

  test("plugin-off degradation paths honor A-spec §3.2", async ({
    request,
    page,
  }) => {
    await createDoc(
      request,
      "Plugin Off Test Doc",
      "Simple paragraph to verify plugin-off behavior.",
    );

    // 1) progress off -> A1 never calls /api/progress/*
    const progressCalls = [];
    page.on("request", (req) => {
      if (req.url().includes("/api/progress")) progressCalls.push(req.url());
    });
    await setPlugin(request, "progress", false);
    await page.goto("/#/");
    await expect(page.locator(".study-book")).toBeVisible();
    expect(progressCalls).toHaveLength(0);

    // 2) stats off -> A5 disabled notice, A6 hides badge
    // The live left page only: a turning stand-in briefly carries the previous view.
    const disabledPanel = page.locator(".study-page-left .study-disabled-panel");
    await setPlugin(request, "stats", false);
    await page.goto("/#/records");
    await expect(disabledPanel).toBeVisible();
    await page.goto("/#/children");
    await expect(page.locator("[data-children-today-badge]")).toHaveCount(0);

    // 3) theme off -> top bar theme button hidden
    await setPlugin(request, "theme", false);
    await page.goto("/#/");
    await expect(page.locator("#study-theme-cycle")).toBeHidden();

    // 4) collections off -> A4 disabled notice
    await setPlugin(request, "collections", false);
    await page.goto("/#/vocabulary");
    await expect(disabledPanel).toContainText("词句收藏已关闭");

    // 5) all A3 plugins off -> A3 disabled notice
    await setPlugin(request, "notes", false);
    await setPlugin(request, "bookmarks", false);
    await page.goto("/#/notes");
    await expect(disabledPanel).toContainText("批注相关功能已关闭");

    // Restore all plugins
    await enableAll(request);
  });
});
