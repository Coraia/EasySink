import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { enableAll, home, requireDigitalPdf } from "./reader-helpers.js";

const book = "A History of the Early Church";
const chapter = `${book} · 原页 649–656`;
const snippet = "The letters were collected in the spring and carried across the sea by hand.";

test.beforeEach(async ({ request }) => enableAll(request));

test("the fifth book peeks inside the list, not behind the daily collection", async ({ page }) => {
  await page.route("**/api/progress/reading-now*", route => route.fulfill({ json: {
    items: Array.from({ length: 5 }, (_, i) => ({
      item_type: "book", doc_id: i + 1, title: i ? `Book ${i}` : book,
      chapter_title: chapter, chapter_count: 48, chapter_index: 11, snippet,
    })),
  }}));
  await page.route("**/api/documents/*/progress/excerpt", route =>
    route.fulfill({ json: { blocks: [{ id: "opening", text: snippet }] } }));
  await page.route("**/api/collections/resurface", route =>
    route.fulfill({ json: { enabled: true, item: { book_title: book, title: chapter, quote: snippet.repeat(4) } } }));
  await page.goto("/#/");
  await expect(page.locator(".now-list")).toBeVisible();
  await expect(page.locator(".now-meta-title")).toHaveText(chapter);
  await expect(page.locator(".now-resurface-source")).toHaveText(`— ${chapter}`);
  for (const [width, height] of [[1440, 956], [1200, 780], [960, 640]]) {
    await page.setViewportSize({ width, height });
    const metrics = await page.evaluate(() => {
      const el = s => document.querySelector(s);
      const box = s => el(s).getBoundingClientRect();
      const last = box(".now-row:last-child");
      const list = box(".now-list");
      return {
        peek: (list.bottom - last.top) / last.height,
        margin: box(".study-page-right").bottom - box(".now-resurface").bottom,
        scroll: el(".study-page-right").scrollHeight - el(".study-page-right").clientHeight,
        overflow: [document.documentElement, ...document.querySelectorAll(".study-page")].map(n => n.scrollWidth - n.clientWidth),
        tab: parseFloat(getComputedStyle(el(".study-tab")).fontSize),
        gap: box(".study-tab:nth-child(2)").top - box(".study-tab").bottom,
        scrollbar: getComputedStyle(el(".study-page")).scrollbarWidth,
        select: getComputedStyle(el(".study-tab")).userSelect,
        search: getComputedStyle(el("#shelf-search")).backgroundColor,
      };
    });
    expect.soft(metrics, `${width}×${height}`).toMatchObject({
      scroll: 0, overflow: [0, 0, 0], scrollbar: "none", select: "none",
      search: expect.not.stringMatching(/transparent|, 0\)$/),
    });
    expect.soft(metrics.tab).toBeLessThanOrEqual(14);
    expect.soft(metrics.gap).toBeGreaterThanOrEqual(10);
    expect.soft(metrics.margin).toBeGreaterThan(12);
    expect.soft(metrics.peek).toBeCloseTo(0.5, 1);
  }
  await page.locator(".now-list").hover();
  await page.mouse.wheel(0, 500);
  await expect(page.locator(".now-row").last()).toBeInViewport({ ratio: 0.98 });
});

test("switching covers interrupts feedback and respects reduced motion", async ({ page }) => {
  await page.route("**/api/progress/reading-now*", route => route.fulfill({ json: {
    items: [1, 2, 3].map(doc_id => ({ doc_id, title: `Book ${doc_id}` })),
  }}));
  await page.route("**/api/documents/*/progress/excerpt", route =>
    route.fulfill({ json: { blocks: [{ text: route.request().url() }] } }));
  await page.route("**/api/collections/resurface", route => route.fulfill({ json: {
    enabled: true, interval_days: 7, item: { kind: "word", quote: route.request().method() },
  }}));
  await page.goto("/#/");
  await expect(page.locator(".now-resurface")).toContainText("每 7 天");
  await expect(page.locator(".now-resurface a")).toHaveAttribute("href", "#/vocabulary");
  await page.getByText("换一条").click();
  await expect(page.locator(".now-resurface")).toContainText("POST");
  const rows = page.locator(".now-row");
  const duration = await rows.evaluateAll(els => {
    els[1].click();
    const a = els[1].querySelector(".mini-cover").getAnimations()[0];
    els[2].click();
    return [a.playState, a.effect.getTiming().duration];
  });
  expect(duration).toEqual(["idle", 280]);
  await expect(page.locator(".now-excerpt-body")).toContainText("/3/progress");
  await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await rows.first().click();
  await expect(page.locator(".now-excerpt-body")).toContainText("/1/progress");
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
});

test("desktop suppresses viewport swipes and browser menus, not scrolling or editing", async ({ page }) => {
  await page.addInitScript(() => { window.wiseReaderDesktop = { nativeTrackpad: true }; });
  await page.route("**/api/progress/reading-now*", route => route.fulfill({ json: {
    items: Array.from({ length: 5 }, (_, i) => ({
      item_type: "book", doc_id: i + 1, title: `Book ${i + 1}`, snippet,
    })),
  }}));
  await page.route("**/api/documents/*/progress/excerpt", route =>
    route.fulfill({ json: { blocks: [{ id: "p1", text: snippet }] } }));
  await page.route("**/api/collections/resurface", route =>
    route.fulfill({ json: { enabled: false, item: null } }));
  await page.setViewportSize({ width: 1200, height: 780 });
  await page.goto("/#/");
  await expect(page.locator(".now-list")).toBeVisible();
  const result = await page.evaluate(() => {
    const tab = document.querySelector(".study-tab");
    const list = document.querySelector(".now-list");
    const textNode = [...tab.childNodes].find(n => n.nodeType === Node.TEXT_NODE) || tab.firstChild;
    const options = { bubbles: true, cancelable: true };
    const menu = target => target.dispatchEvent(new MouseEvent("contextmenu", options));
    const wheel = (target, deltaX, deltaY) => target.dispatchEvent(new WheelEvent("wheel", { ...options, deltaX, deltaY }));
    const rootStyle = getComputedStyle(document.documentElement);
    const listStyle = getComputedStyle(list);
    return {
      bounceX: rootStyle.overscrollBehaviorX,
      bounceY: rootStyle.overscrollBehaviorY,
      listOverflowX: listStyle.overflowX,
      listBounceX: listStyle.overscrollBehaviorX,
      horizontal: wheel(tab, 80, 2),
      horizontalTextNode: wheel(textNode, 80, 2),
      verticalChrome: wheel(tab, 2, 80),
      verticalList: wheel(list, 2, 80),
      menu: menu(tab),
      menuTextNode: menu(textNode),
      edit: menu(document.querySelector("#shelf-search")),
    };
  });
  expect(result).toEqual({
    bounceX: "none",
    bounceY: "none",
    listOverflowX: "hidden",
    listBounceX: "none",
    horizontal: false,
    horizontalTextNode: false,
    verticalChrome: false,
    verticalList: true,
    menu: false,
    menuTextNode: false,
    edit: true,
  });

  // Narrow viewport (< 960px) must still lock horizontal overflow and overscroll.
  await page.setViewportSize({ width: 820, height: 900 });
  const narrow = await page.evaluate(() => {
    const tab = document.querySelector(".study-tab");
    const bodyStyle = getComputedStyle(document.body);
    return {
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyBounceX: bodyStyle.overscrollBehaviorX,
      horizontal: tab.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX: 80, deltaY: 0 })),
    };
  });
  expect(narrow).toEqual({ docOverflow: 0, bodyBounceX: "none", horizontal: false });
});

test("reader page-leaf locks horizontal overflow and overscroll even when hovering paragraph actions (#196)", async ({ page, request }) => {
  await page.addInitScript(() => { window.wiseReaderDesktop = { nativeTrackpad: true }; });
  const text = Array.from({ length: 30 }, (_, i) => `${i + 1}. ${snippet.repeat(2)}`).join("\n\n");
  const doc = await (await request.post("/api/documents", { data: { title: book, text } })).json();
  const block = doc.blocks[0];
  const start = block.text.indexOf("letters");
  await request.post("/api/notes", {
    data: {
      doc_id: doc.id,
      quote: "letters",
      body: "Horizontal overflow regression note",
      anchor: { version: doc.version, block_id: block.id, start, end: start + 7, quote: "letters" },
    },
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/#/read/${doc.id}`);
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  await page.locator("#article [data-block]").first().hover();
  const btnBox = await page.locator(".page-leaf .paragraph-actions button").first().boundingBox();
  if (btnBox) {
    await page.mouse.move(btnBox.x + btnBox.width / 2, btnBox.y + btnBox.height / 2);
    await page.mouse.wheel(80, 0);
  }
  const leafCheck = await page.evaluate(() => {
    const leaf = document.querySelector(".page-leaf");
    const btn = leaf.querySelector(".paragraph-actions button");
    const style = getComputedStyle(leaf);
    const horizontalOnBtn = btn
      ? btn.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX: 60, deltaY: 0 }))
      : null;
    return {
      overflowX: style.overflowX,
      bounceX: style.overscrollBehaviorX,
      scrollLeft: leaf.scrollLeft,
      horizontalOnBtn,
    };
  });
  expect(leafCheck).toEqual({
    overflowX: "hidden",
    bounceX: "none",
    scrollLeft: 0,
    horizontalOnBtn: false,
  });
});

test("vocabulary keeps the full page range without repeating the book title", async ({ page }) => {
  await page.route("**/api/collections?kind=word*", route => route.fulfill({ json: {
    items: [{id: 1, book_title: book, title: chapter, quote: "letters"}],
  }}));
  await page.goto("/#/vocabulary");
  await expect(page.locator(".vocab-source-btn")).toHaveText(chapter);
  await expect(page.locator(".vocab-source-btn")).toHaveCSS("white-space", "normal");
});

test("notes continue between spreads, not between facing pages", async ({ page }) => {
  await page.route("**/api/collections?*", route => route.fulfill({ json: { items: [] } }));
  await page.route("**/api/bookmarks", route => route.fulfill({ json: [] }));
  await page.route("**/api/notes", route => route.fulfill({ json: Array.from({ length: 10 }, (_, id) => ({
    id, doc_id: 7, book_id: 5, book_title: book, title: chapter, quote: "agapae", body: snippet,
  })) }));
  await page.goto("/#/notes");
  await page.locator('[data-notes-book="book:5"]').click();
  await expect(page.locator(".notes-book-head")).toHaveCount(2);
  expect(await page.locator(".notes-book-cont").count()).toBe(0);
  await page.locator('[data-notes-page="next"]').click();
  await expect(page.locator(".study-page-left .notes-book-cont")).toHaveText("（续）");
});

test("a note on the last PDF page targets its exact occurrence even during reflow", async ({ page, request }) => {
  await requireDigitalPdf(request);
  const buffer = execFileSync(".venv/bin/python", [
    "-c",
    "import sys; sys.path.insert(0, 'tests'); from pdf_prose_fixture import pdf_fixture; sys.stdout.buffer.write(pdf_fixture('annotation-pending'))",
  ]);
  const response = await request.post("/api/pdf/imports", {
    multipart: { engine: "digital", file: { name: "survey.pdf", mimeType: "application/pdf", buffer } },
  });
  const { book_id } = await response.json();
  const getPdf = async () => (await (await request.get(`/api/pdf/books/${book_id}`)).json()).pdf;
  await expect.poll(async () => (await getPdf()).ready_pages).toBe(3);
  const id = (await getPdf()).reading_doc_id;
  const doc = await (await request.get(`/api/documents/${id}?compact=true`)).json();
  const quote = "discrepancy";
  const block = doc.blocks.findLast(b => b.text.includes(quote));
  const start = block.text.lastIndexOf(quote);
  const anchor = {
    version: doc.version, block_id: block.id, start, end: start + quote.length, quote,
    pdf_source: { ...block.source, book_id, source_sha256: doc.pdf.source_sha256 },
  };
  const note = await request.post("/api/notes", { data: { doc_id: id, quote, anchor, body: "Last survey" } });
  expect(note.ok()).toBeTruthy();
  await page.goto("/#/notes");
  for (const width of [1440, 1000]) {
    await page.locator("[data-notes-book]", { hasText: "Last survey" }).click();
    await page.locator(".notes-entry", { hasText: "Last survey" }).locator("[data-jump-uid]").click();
    await page.waitForSelector("#article [data-block]");
    await page.setViewportSize({ width, height: 1000 });
    await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
    await expect(page.locator(`#article [data-block="${block.id}"] .has-note`).first()).toBeVisible();
    await home(page);
    await expect(page.locator(".now-list")).toBeVisible();
    await page.locator('[data-study-tab="notes"]').click();
  }
});

test("author sort explains fallback instead of sorting unknown authors by format", async ({ request, page }) => {
  for (const [title, author, source] of [["Zulu", "", "epub"], ["Alpha", "", "pdf"], ["Beta", "Zed", "epub"]]) {
    const res = await request.post("/api/library/books", { data: { title, author, source } });
    expect(res.ok()).toBeTruthy();
  }
  await page.goto("/#/library");
  await expect(page.locator("#catalog-search")).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await page.locator("[data-cat-sort=author]").click();
  await expect(page.getByRole("status").filter({ hasText: "缺少作者" })).toBeVisible();
  await expect(page.locator('.catalog-entry[data-catalog-state="unread"] .catalog-entry-title').filter({
    hasText: /^(Beta|Alpha|Zulu)$/,
  })).toHaveText(["Beta", "Alpha", "Zulu"]);
  await page.locator("[data-cat-sort=title]").click();
  await expect(page.getByText(/缺少作者/)).toHaveCount(0);
});

test("a late note opens its source and repeated reader returns leave a usable study", async ({ page, request }) => {
  const text = Array.from({ length: 95 }, (_, i) => `${i}. ${snippet.repeat(3)} ${i === 90 ? "agapae" : "other"}`).join("\n\n");
  const doc = await (await request.post("/api/documents", { data: { title: book, text } })).json();
  const block = doc.blocks.find(b => b.text.includes("agapae"));
  const start = block.text.indexOf("agapae");
  const anchor = { version: doc.version, block_id: block.id, quote: "agapae", start, end: start + 6 };
  const note = await request.post("/api/notes", { data: { doc_id: doc.id, body: "Late note", quote: anchor.quote, anchor } });
  expect(note.ok()).toBeTruthy();
  await page.goto("/#/notes");
  for (let i = 0; i < 2; i++) {
    await page.locator(`[data-notes-book="doc:${doc.id}"]`).click();
    await page.locator(".notes-entry", { hasText: "Late note" }).locator("[data-jump-uid]").click();
    if (i === 1) {
      await page.waitForFunction(id => document.querySelector("#article") && !localStorage.getItem(`wr2:jump:${id}`), doc.id);
      await page.setViewportSize({ width: 1050, height: 760 });
    }
    await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
    await expect(page.locator(`#article [data-block="${block.id}"] .has-note`).first()).toBeVisible();
    await home(page);
    await expect(page.locator(".now-list")).toBeVisible();
    await page.locator('[data-study-tab="notes"]').click();
    await expect(page.locator(`[data-notes-book="doc:${doc.id}"]`)).toBeVisible();
  }
});

test("the shelf separates finished books, keeps archive and moves PDF progress to details", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const books = ["running", "partial"].map((state, i) => ({
    id: i + 1, title: `Survey ${i}`, author: "A. Reader", source: "pdf", reading_state: "reading",
    progress_percent: 33, chapters: [{ doc_id: i + 7 }],
    pdf: { book_id: i + 1, reading_doc_id: i + 7, ready_pages: 2, page_count: 12, task: { state } },
  }));
  await page.route("**/api/library/books", route => route.fulfill({ json: books }));
  await page.route("**/api/pdf/books/*", route => route.fulfill({ json: books[0] }));
  await page.route("**/api/documents", route => route.fulfill({ json: [
    { id: 21, title: "Done", reading_state: "finished" },
    { id: 22, title: "Stored", archived: true },
    ...Array.from({ length: 24 }, (_, i) => ({ id: i + 23, title: `Unread ${i}`, reading_state: "unread" })),
  ] }));
  await page.goto("/#/library");
  const first = page.locator('[data-card-key="pdf-1"]');
  await expect(first).toContainText("12 页");
  await expect(first).toContainText("33%");
  await expect(first.locator("[data-card-open]")).toHaveAttribute("href", "#/read/7");
  await expect(first.locator(".catalog-details")).toHaveText("详情");
  await expect(page.locator('[data-card-key="pdf-2"]')).toContainText("处理异常");
  await expect(page.locator(".pdf-import-progress")).toHaveCount(0);
  await first.locator(".catalog-details").click();
  await expect(page.locator(".pdf-preparation .pdf-import-progress")).toBeVisible();
  await page.getByRole("link", { name: "← 书架" }).click();
  await expect(page.locator("[data-catalog-part=reading]")).toBeVisible();
  await page.locator("[data-cat-filter=archived]").click();
  await expect(page.locator(".catalog-entry")).toContainText("Stored");
  await page.locator(".catalog-footer [data-cat-filter=all]").click();
  const seen = [];
  let sawDone = false;
  for (let step = 0; step < 10; step++) {
    seen.push(
      ...(await page
        .locator('.catalog-entry[data-catalog-state="unread"] .catalog-entry-title')
        .allTextContents()),
    );
    if (await page.locator('.catalog-entry[data-catalog-state="finished"]').count()) {
      await expect(page.locator('.catalog-entry[data-catalog-state="finished"]')).toContainText("Done");
      sawDone = true;
    }
    if (step >= 1) {
      const leftCount = await page.locator(".study-page-left .catalog-entry").count();
      expect(leftCount).toBeGreaterThan(0);
    }
    const nextBtn = page.locator("[data-cat-page=next]");
    if (!(await nextBtn.count()) || !(await nextBtn.isEnabled())) break;
    await page.locator("[data-cat-page=next]").click();
  }
  expect(new Set(seen).size).toBe(24);
  expect(sawDone).toBe(true);
});

test("A2 catalog flows skewed libraries continuously across columns and normalizes A-Z/# index", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const docs = [
    { id: 1, title: "The Republic", author: "Plato", reading_state: "reading", progress_percent: 42 },
    { id: 2, title: "A Tale of Two Cities", author: "Dickens", reading_state: "reading", progress_percent: 15 },
    { id: 3, title: "An Enquiry Concerning Human Understanding", author: "Hume", reading_state: "unread" },
    { id: 4, title: "红楼梦", author: "曹雪芹", reading_state: "unread" },
    { id: 5, title: "2001: A Space Odyssey", author: "Clarke", reading_state: "unread" },
    ...Array.from({ length: 27 }, (_, i) => ({
      id: 10 + i,
      title: `Unread Volume ${String(i + 1).padStart(2, "0")}`,
      reading_state: "unread",
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      id: 100 + i,
      title: `Finished Essay ${i + 1}`,
      reading_state: "finished",
    })),
  ];
  await page.route("**/api/library/books", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/documents", (route) => route.fulfill({ json: docs }));

  for (const [width, height, expectedCols] of [
    [1440, 900, "4"],
    [1024, 720, "2"],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto("/#/library");
    await expect(page.locator("#catalog-search")).toHaveAttribute("placeholder", "检索书架…");
    await expect(page.locator(".catalog-cols").first()).toHaveAttribute(
      "data-catalog-cols",
      expectedCols,
    );
    await expect(page.locator('[data-az="#"]')).toBeInViewport({ ratio: 0.99 });

    let pageTurns = 0;
    const finishedSeen = new Set();
    while (true) {
      if (pageTurns >= 1) {
        expect(await page.locator(".study-page-left .catalog-entry").count()).toBeGreaterThan(0);
      }
      for (const title of await page
        .locator('.catalog-entry[data-catalog-state="finished"] .catalog-entry-title')
        .allTextContents()) {
        finishedSeen.add(title);
      }
      const nextBtn = page.locator("[data-cat-page=next]");
      if (!(await nextBtn.count()) || !(await nextBtn.isEnabled())) break;
      await nextBtn.click();
      pageTurns++;
    }
    expect(pageTurns).toBeGreaterThanOrEqual(1);
    expect(finishedSeen.size).toBe(5);
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/#/library");
  await expect(page.locator('[data-az="Q"]')).toBeDisabled();
  await expect(page.locator('[data-az="Z"]')).toBeDisabled();
  await expect(page.locator('[data-az="R"]')).toBeEnabled();
  await expect(page.locator('[data-az="T"]')).toBeEnabled();
  await expect(page.locator('[data-az="E"]')).toBeEnabled();
  await expect(page.locator('[data-az="#"]')).toBeEnabled();

  await page.locator('[data-az="R"]').click();
  await expect(page.locator(".catalog-entry-title")).toHaveText(["The Republic"]);
  await page.locator('[data-az="T"]').click();
  await expect(page.locator(".catalog-entry-title")).toHaveText(["A Tale of Two Cities"]);
  await page.locator('[data-az="E"]').click();
  await expect(page.locator(".catalog-entry-title")).toHaveText([
    "An Enquiry Concerning Human Understanding",
  ]);
  await page.locator('[data-az="#"]').click();
  const hashTitles = await page.locator(".catalog-entry-title").allTextContents();
  expect(hashTitles.sort()).toEqual(["2001: A Space Odyssey", "红楼梦"]);
});

test("book summaries and the alphabet include collections beyond the first 200", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/bookmarks", route => route.fulfill({ json: [] }));
  await page.route("**/api/notes", route => route.fulfill({ json: [] }));
  await page.route("**/api/collections?*", route => {
    const params = new URL(route.request().url()).searchParams;
    const offset = Number(params.get("offset"));
    const items = Array.from({ length: 201 }, (_, id) => ({
      id, kind: params.get("kind"), doc_id: id === 200 ? 2 : 1,
      title: id === 200 ? "Alpha" : "Zulu", quote: id === 200 ? "apple" : "zebra",
      created_at: id === 200 ? "2026-01-01" : "2026-01-02",
    }));
    return route.fulfill({ json: { items: items.slice(offset, offset + 200), total: items.length } });
  });
  await page.goto("/#/notes");
  const summaries = page.locator(".notes-summary");
  await expect(summaries.first()).toContainText("Zulu");
  await expect(summaries.first()).toContainText("共 200 条");
  await expect(page.locator(".notes-rail-count")).toContainText("201 条");
  await page.locator("[data-notes-sort=title]").click();
  await expect(summaries.first()).toContainText("Alpha");
  await page.locator("[data-notes-sort=count]").click();
  await expect(summaries.first()).toContainText("Zulu");
  await page.goto("/#/vocabulary");
  await expect(page.locator(".vocab-word").first()).toHaveText("apple");
  await page.locator("[data-vocab-az=A]").click();
  await expect(page.locator(".vocab-word")).toHaveText("apple");
});

test("a slow opening excerpt does not block returning to the study or switching tabs", async ({ page, request }) => {
  const doc = await (await request.post("/api/documents", { data: { title: "Delayed excerpt", text: snippet } })).json();
  await request.put(`/api/documents/${doc.id}/progress`, { data: { scroll_ratio: 0.25 } });
  await page.goto(`/#/read/${doc.id}`);
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  await page.route("**/api/documents/*/progress/excerpt", async route => {
    await delayed;
    await route.fulfill({ json: { blocks: [{ text: snippet }] } });
  });
  try {
    const pending = page.waitForRequest("**/api/documents/*/progress/excerpt");
    await home(page);
    await pending;
    await expect(page.locator(".now-list")).toBeVisible({ timeout: 2000 });
    await page.locator("[data-study-tab=notes]").click();
    await expect(page.locator(".study-book-notes")).toBeVisible();
  } finally {
    release();
  }
});

test("resurface card keeps fixed height across short and long quotes and truncates at word boundaries (C7)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route("**/api/progress/reading-now*", route => route.fulfill({ json: {
    items: [{ item_type: "book", doc_id: 1, title: "Dune", chapter_count: 48, chapter_index: 11, snippet }],
  }}));
  await page.route("**/api/documents/*/progress/excerpt", route =>
    route.fulfill({ json: { blocks: [{ id: "p1", text: snippet }] } }));
  const longQuote = "It is only with the heart that one can see rightly; what is essential is invisible to the eye and remains forever true across the quiet desert sands.";
  await page.route("**/api/collections/resurface", route => {
    const isNext = route.request().method() === "POST";
    return route.fulfill({ json: {
      enabled: true,
      interval_days: 3,
      item: { book_title: "The Little Prince", title: "Ch 21", quote: isNext ? longQuote : "courage" },
    }});
  });
  await page.goto("/#/");
  const card = page.locator(".now-resurface");
  await expect(card).toBeVisible();
  const shortBox = await card.boundingBox();
  await page.getByText("换一条").click();
  await expect(card.locator("blockquote")).toContainText("…");
  const rendered = await card.locator("blockquote").textContent();
  expect(rendered).not.toMatch(/[a-zA-Z]…$/);
  const longBox = await card.boundingBox();
  expect(Math.abs(longBox.height - shortBox.height)).toBeLessThanOrEqual(1);
  const margin = await page.evaluate(() =>
    document.querySelector(".study-page-right").getBoundingClientRect().bottom -
    document.querySelector(".now-resurface").getBoundingClientRect().bottom);
  expect(margin).toBeGreaterThan(12);
});

test("layered thumb tabs, hardcover cover templates, and A2/A3/A4 prototype geometry hold", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route("**/api/progress/reading-now*", route => route.fulfill({ json: {
    items: [
      { item_type: "book", doc_id: 1, title: "Dune", author: "Frank Herbert", chapter_count: 48, chapter_index: 11, snippet },
      { item_type: "book", doc_id: 2, title: "The Little Prince", author: "Antoine", chapter_count: 27, chapter_index: 6, snippet },
    ],
  }}));
  await page.route("**/api/documents/*/progress/excerpt", route =>
    route.fulfill({ json: { blocks: [{ id: "p1", text: snippet }] } }));
  await page.route("**/api/collections/resurface", route =>
    route.fulfill({ json: { enabled: false, item: null } }));
  await page.goto("/#/");
  await expect(page.locator(".now-list")).toBeVisible();

  const shellCheck = await page.evaluate(() => {
    const rightPage = document.querySelector(".study-page-right");
    const activeTab = document.querySelector(".study-tab.is-active");
    const inactiveTab = document.querySelector(".study-tab:not(.is-active)");
    const cover = document.querySelector(".mini-cover");
    return {
      pageZ: Number(getComputedStyle(rightPage).zIndex),
      activeZ: Number(getComputedStyle(activeTab).zIndex),
      inactiveZ: Number(getComputedStyle(inactiveTab).zIndex),
      activeFontSize: parseFloat(getComputedStyle(activeTab).fontSize),
      tabGap: inactiveTab.getBoundingClientRect().top - activeTab.getBoundingClientRect().bottom,
      coverTemplate: cover?.dataset.coverTemplate,
      hasFrame: Boolean(cover?.querySelector(".mini-cover-frame")),
      hasSpine: Boolean(cover?.querySelector(".mini-cover-spine")),
    };
  });
  expect(shellCheck.activeZ).toBeGreaterThan(shellCheck.pageZ);
  expect(shellCheck.inactiveZ).toBeLessThan(shellCheck.pageZ);
  expect(shellCheck.activeFontSize).toBeLessThanOrEqual(14);
  expect(shellCheck.tabGap).toBeGreaterThanOrEqual(10);
  expect(["framed", "ruled"]).toContain(shellCheck.coverTemplate);
  expect(shellCheck.hasFrame).toBe(true);
  expect(shellCheck.hasSpine).toBe(true);

  await page.route("**/api/library/books", route => route.fulfill({ json: [
    { id: 1, title: "Dune", author: "Frank Herbert", reading_state: "reading", progress_percent: 37, chapters: [{ doc_id: 1 }] },
  ] }));
  await page.route("**/api/documents", route => route.fulfill({ json: [
    { id: 2, title: "1984", author: "George Orwell", reading_state: "unread" },
  ] }));
  await page.goto("/#/library");
  await expect(page.locator(".catalog-head").first()).toBeVisible();
  await expect(page.locator(".study-turn-layer")).toHaveCount(0);
  await expect(page.locator('.catalog-entry[data-catalog-state="unread"] .catalog-entry-dots')).toHaveCount(1);
  await expect(page.locator(".catalog-search-icon")).toBeVisible();
  const catAlign = await page.evaluate(() => {
    const heads = [...document.querySelectorAll(".catalog-head")].map(el => el.getBoundingClientRect().bottom);
    return Math.abs(heads[0] - heads[1]);
  });
  expect(catAlign).toBeLessThanOrEqual(2);

  await page.route("**/api/bookmarks", route => route.fulfill({ json: [] }));
  await page.route("**/api/collections?*", route => route.fulfill({ json: { items: [], total: 0 } }));
  await page.route("**/api/notes", route => route.fulfill({ json: [
    { id: 1, doc_id: 1, book_id: 1, book_title: "Sapiens", title: "Sapiens · Ch 14", quote: "order", body: "短词笔记", created_at: "2026-05-01T00:00:00Z" },
    { id: 2, doc_id: 1, book_id: 1, book_title: "Sapiens", title: "Sapiens · Ch 15", quote: snippet, body: "长句感悟", created_at: "2026-05-02T00:00:00Z" },
  ] }));
  await page.goto("/#/notes");
  await expect(page.locator(".notes-summary").first()).toBeVisible();
  await expect(page.locator(".study-turn-layer")).toHaveCount(0);
  await page.locator('[data-notes-book="book:1"]').click();
  await expect(page.locator(".notes-entry-num")).toHaveText(["1.", "2."]);
  await expect(page.locator(".study-turn-layer")).toHaveCount(0);
  await expect(page.locator(".notes-entry.is-short")).toHaveCount(1);
  const dateFlush = await page.evaluate(() => {
    const foot = document.querySelector(".notes-margin-foot").getBoundingClientRect();
    const date = document.querySelector(".notes-margin-date").getBoundingClientRect();
    return Math.abs(foot.right - date.right);
  });
  expect(dateFlush).toBeLessThanOrEqual(2);

  await page.unroute("**/api/collections?*");
  await page.route("**/api/collections?*", route => route.fulfill({ json: {
    items: Array.from({ length: 12 }, (_, i) => ({
      id: i + 1, kind: "word", doc_id: 1, book_title: "Dune", title: `Ch ${i + 1}`,
      quote: `word${String(i).padStart(2, "0")}`, phonetic: "wɜːd",
      explanation: { kind: "context", text: "词义解释" }, context: snippet,
      anchor: { block_id: "b1", start: 0, end: 4, quote: "word" }, understood: i % 2 === 0,
    })),
    total: 12,
    week_new_count: 4,
  } }));
  await page.goto("/#/vocabulary");
  await expect(page.locator(".vocab-head").first()).toBeVisible();
  await expect(page.locator(".study-turn-layer")).toHaveCount(0);
  await expect(page.locator(".study-page-left [data-pending]")).toContainText("待重温 6");
  const vocabAlign = await page.evaluate(() => {
    const heads = [...document.querySelectorAll(".vocab-head")].map(el => el.getBoundingClientRect().bottom);
    const colScroll = [...document.querySelectorAll(".vocab-col")].map(el => el.scrollHeight - el.clientHeight);
    return { diff: Math.abs(heads[0] - heads[1]), colScroll };
  });
  expect(vocabAlign.diff).toBeLessThanOrEqual(2);
  expect(vocabAlign.colScroll).toEqual([0, 0]);
});

test("responsive SVG book shell survives animated tab turns, centers the book, tracks themes, and collapses below 960px", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route("**/api/progress/reading-now*", route => route.fulfill({ json: {
    items: [{ item_type: "book", doc_id: 1, title: "Dune", snippet }],
  }}));
  await page.route("**/api/documents/*/progress/excerpt", route =>
    route.fulfill({ json: { blocks: [{ id: "p1", text: snippet }] } }));
  await page.route("**/api/collections/resurface", route =>
    route.fulfill({ json: { enabled: false, item: null } }));
  await page.route("**/api/bookmarks", route => route.fulfill({ json: [] }));
  await page.route("**/api/collections?*", route => route.fulfill({ json: { items: [], total: 0 } }));
  await page.route("**/api/notes", route => route.fulfill({ json: [
    { id: 1, doc_id: 1, book_id: 1, book_title: "Dune", title: "Dune · Ch 1", quote: snippet, body: "批注", created_at: "2026-05-01T00:00:00Z" },
  ] }));

  await page.goto("/#/");
  await expect(page.locator('.study-shell-svg.is-active-page path[data-unified-tab="now"]')).toHaveCount(1);
  await expect(page.locator(".study-shell-svg.is-inactive [data-shell-tab]")).toHaveCount(5);
  await expect(page.locator(".study-shell-svg [data-deck]")).toHaveCount(20);

  // Physical z-order: deepest tab paints first, shallowest tab paints last (directly beneath active sheet).
  const nowOrder = await page.locator(".study-shell-svg.is-inactive [data-shell-tab]").evaluateAll((nodes) =>
    nodes.map((node) => node.dataset.shellTab),
  );
  expect(nowOrder).toEqual(["children", "records", "vocabulary", "notes", "catalog"]);

  // Open book is centered horizontally (left margin balances protruding right tabs).
  const centering = await page.evaluate(() => {
    const bookRect = document.querySelector(".study-book").getBoundingClientRect();
    const spineRect = document.querySelector(".study-spine").getBoundingClientRect();
    return {
      bookOffset: Math.abs((bookRect.left + bookRect.right) / 2 - window.innerWidth / 2),
      spineOffset: Math.abs(spineRect.left - window.innerWidth / 2),
    };
  });
  expect(centering.bookOffset).toBeLessThanOrEqual(2);
  expect(centering.spineOffset).toBeLessThanOrEqual(2);

  // Animated 3D page turns must never wipe out the SVG shell or tabs, and depth order updates around the active tab.
  for (const tab of ["notes", "now"]) {
    await page.locator(`[data-study-tab="${tab}"]`).click();
    await expect(page.locator(`.study-stage[data-study-view="${tab}"]`)).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
    await expect(page.locator(`.study-shell-svg.is-active-page path[data-unified-tab="${tab}"]`)).toHaveCount(1);
    await expect(page.locator(".study-shell-svg.is-inactive [data-shell-tab]")).toHaveCount(5);
    await expect(page.locator(".study-shell-svg [data-deck]")).toHaveCount(20);
    if (tab === "notes") {
      const notesDepths = await page.locator(".study-shell-svg.is-inactive [data-shell-tab]").evaluateAll((nodes) =>
        nodes.map((node) => Number(node.dataset.tabDepth)),
      );
      expect(notesDepths).toEqual([3, 2, 2, 1, 1]);
    }
  }

  // Paper color of unified SVG page matches --paper across all three themes (0 color delta).
  for (const theme of ["paper", "sepia", "night"]) {
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const colors = await page.evaluate(() => {
      const probe = document.createElement("div");
      probe.style.backgroundColor = "var(--paper)";
      document.body.appendChild(probe);
      const expected = getComputedStyle(probe).backgroundColor;
      probe.remove();
      const fill = getComputedStyle(document.querySelector(".es-book-right-unified")).fill;
      return { expected, fill };
    });
    expect(colors.fill).toBe(colors.expected);
    await page.locator("#study-theme-cycle").click();
  }

  // Asymmetric settings spread aligns SVG spine to the 27% divider with no active ear.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/#/profile");
  await expect(page.locator('.study-shell-svg.is-active-page path[data-unified-tab="none"]')).toHaveCount(1);
  await expect(page.locator(".study-shell-svg.is-inactive [data-shell-tab]")).toHaveCount(6);
  const spineDelta = await page.evaluate(() => {
    const wrap = document.querySelector(".study-book-wrap").getBoundingClientRect();
    const domSpine = document.querySelector(".study-spine").getBoundingClientRect().left - wrap.left;
    const svgSpine = Number(document.querySelector(".es-book-spine-line").getAttribute("x1"));
    return Math.abs(domSpine - svgSpine);
  });
  expect(spineDelta).toBeLessThanOrEqual(2);

  // Below 960px, SVG shell collapses cleanly and pages fall back to solid paper backgrounds.
  await page.setViewportSize({ width: 820, height: 900 });
  await expect(page.locator(".study-shell-svg.is-active-page path")).toHaveCount(0);
  await expect(page.locator(".study-page-left")).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

  // Widening back above 960px restores the SVG shell via ResizeObserver.
  await page.setViewportSize({ width: 1200, height: 800 });
  await expect(page.locator('.study-shell-svg.is-active-page path[data-unified-tab="none"]')).toHaveCount(1);
});
test("A1 covers stay bounded, preview switching avoids flicker, resurface snoozes & jumps, and A3 searches across books (#212)", async ({
  page,
}) => {
  const longTitle = "An Exhaustive Investigation Into Nineteenth-Century Maritime Cartography and Celestial Navigation";
  const cjkTitle = "现代西方哲学史讲演录与经典文献选读";
  const pdfTitle = "arxiv-2609.04218v2_attention_is_still_all_you_need.pdf";
  await page.route("**/api/progress/reading-now*", (route) =>
    route.fulfill({
      json: {
        items: [
          { item_type: "document", doc_id: 101, title: longTitle, author: "E. Cartographer", progress_percent: 25 },
          { item_type: "document", doc_id: 102, title: cjkTitle, author: "", progress_percent: 40 },
          { item_type: "document", doc_id: 103, title: pdfTitle, author: "", progress_percent: 12 },
        ],
      },
    }),
  );
  await page.route("**/api/documents/*/progress*", (route) =>
    route.fulfill({
      json: {
        excerpt_blocks: [{ id: "p1", text: `Excerpt content for ${route.request().url().split("/documents/")[1].split("/")[0]}.` }],
      },
    }),
  );
  await page.route("**/api/documents/101?compact=true*", (route) =>
    route.fulfill({ json: { id: 101, title: longTitle, blocks: [{ id: "p1", text: "Excerpt for 101." }] } }),
  );
  await page.route("**/api/documents/102?compact=true*", (route) =>
    route.fulfill({ json: { id: 102, title: cjkTitle, blocks: [{ id: "p1", text: "Excerpt for 102." }] } }),
  );
  await page.route("**/api/documents/103?compact=true*", (route) =>
    route.fulfill({ json: { id: 103, title: pdfTitle, blocks: [{ id: "p1", text: "Excerpt for 103." }] } }),
  );
  const snoozeCalls = [];
  await page.route("**/api/collections/resurface", async (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON();
      snoozeCalls.push(body);
      return route.fulfill({
        json: {
          enabled: true,
          interval_days: 3,
          item: null,
          reason: "30 天内暂不重温此条收藏。",
        },
      });
    }
    return route.fulfill({
      json: {
        enabled: true,
        interval_days: 3,
        item: {
          id: 77,
          kind: "excerpt",
          quote: "Quiet clarity comes from careful reading.",
          book_title: "Study Essays",
          title: "Ch 2",
        },
      },
    });
  });
  await page.route("**/api/collections/77/source", (route) =>
    route.fulfill({
      json: { available: false, doc_id: null, reason: "原文已移走，仍保留此条收藏快照。" },
    }),
  );

  await page.goto("/#/");
  await expect(page.locator(".now-excerpt-surface")).toBeVisible();

  const coverChecks = await page.evaluate(() =>
    [...document.querySelectorAll(".mini-cover")].map((cover) => {
      const box = cover.getBoundingClientRect();
      const title = cover.querySelector(".mini-cover-title");
      const author = cover.querySelector(".mini-cover-author");
      const tBox = title?.getBoundingClientRect();
      const aBox = author?.getBoundingClientRect();
      return {
        template: cover.dataset.coverTemplate,
        text: title?.textContent || "",
        titleInside: tBox
          ? tBox.left >= box.left - 0.5 &&
            tBox.right <= box.right + 0.5 &&
            tBox.top >= box.top - 0.5 &&
            tBox.bottom <= box.bottom + 0.5
          : true,
        authorInside: aBox
          ? aBox.left >= box.left - 0.5 &&
            aBox.right <= box.right + 0.5 &&
            aBox.bottom <= box.bottom + 0.5
          : true,
      };
    }),
  );
  expect(coverChecks).toHaveLength(3);
  for (const check of coverChecks) {
    expect(["framed", "ruled"]).toContain(check.template);
    expect(check.titleInside).toBe(true);
    expect(check.authorInside).toBe(true);
  }
  expect(coverChecks[2].text).not.toContain(".pdf");
  expect(coverChecks[2].text).not.toContain("_");

  await page.evaluate(() => {
    window.__sawLoadingFlash = false;
    const left = document.querySelector(".study-page-left");
    const observer = new MutationObserver(() => {
      if (left.textContent.includes("正在打开正文")) window.__sawLoadingFlash = true;
    });
    observer.observe(left, { childList: true, subtree: true, characterData: true });
    window.__loadingObserver = observer;
  });
  await page.locator('[data-preview-doc="102"]').click();
  await expect(page.locator(".now-meta-title")).toContainText(cjkTitle);
  const sawFlash = await page.evaluate(() => {
    window.__loadingObserver?.disconnect();
    return window.__sawLoadingFlash;
  });
  expect(sawFlash).toBe(false);
  await page.waitForTimeout(350);
  const running = await page.evaluate(() =>
    document.getAnimations().filter((a) => a.playState === "running").length,
  );
  expect(running).toBe(0);

  const resurface = page.locator(".now-resurface");
  const beforeHeight = await resurface.evaluate((el) => el.getBoundingClientRect().height);
  await page.locator('[data-resurface-jump="77"]').first().click();
  await expect(page.locator("#toast")).toContainText("原文已移走");
  await expect(resurface.locator("blockquote")).toContainText("Quiet clarity");
  await page.locator('[data-resurface-snooze="77"]').click();
  await expect(resurface).toContainText("30 天内暂不重温");
  expect(snoozeCalls).toEqual([{ action: "snooze", id: 77 }]);
  const afterHeight = await resurface.evaluate((el) => el.getBoundingClientRect().height);
  expect(Math.abs(afterHeight - beforeHeight)).toBeLessThanOrEqual(1);

  await page.route("**/api/bookmarks", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/collections?*", (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: 501,
            doc_id: 101,
            book_id: 1,
            book_title: "Maritime Atlas",
            title: "Ch 1",
            quote: "Lanterns guided the harbor boats.",
            my_meaning: "",
            created_at: "2026-06-01T00:00:00Z",
          },
        ],
        total: 1,
      },
    }),
  );
  await page.route("**/api/notes", (route) =>
    route.fulfill({
      json: [
        {
          id: 601,
          doc_id: 102,
          book_id: 2,
          book_title: "Philosophy Notes",
          title: "Lecture 3",
          quote: "Reason illuminates the harbor.",
          body: "关于理性的比喻",
          created_at: "2026-06-02T00:00:00Z",
        },
      ],
    }),
  );
  await page.goto("/#/notes");
  await expect(page.locator(".notes-summary")).toHaveCount(2);
  await page.locator("#notes-search").fill("harbor");
  await expect(page.locator(".notes-entry")).toHaveCount(2);
  await expect(page.locator(".study-book")).toContainText("Maritime Atlas");
  await expect(page.locator(".study-book")).toContainText("Philosophy Notes");
  await page.locator('[data-notes-filter="note"]').click();
  await expect(page.locator(".notes-entry")).toHaveCount(1);
  await expect(page.locator(".notes-entry")).toContainText("关于理性的比喻");
  await page.locator("#notes-search").fill("");
  await expect(page.locator(".notes-entry")).toHaveCount(0);
  await expect(page.locator(".notes-summary")).toHaveCount(1);
});

for (const viewport of [
  { name: "standard-1440x900", width: 1440, height: 900 },
  { name: "narrow-960x720", width: 960, height: 720 },
]) {
  test(`study A1–A5 structural invariants hold at ${viewport.name} (#214)`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    const excerpt =
      "Gentle lantern light drifted across the stone courtyard while quiet voices discussed astronomy and maritime navigation.";
    const readingItems = [
      {
        item_type: "book",
        book_id: 1,
        doc_id: 101,
        title: "The Principles of Maritime Cartography and Celestial Navigation",
        author: "A. H. Sterling",
        chapter_count: 14,
        chapter_index: 3,
        snippet: excerpt,
      },
      {
        item_type: "book",
        book_id: 2,
        doc_id: 102,
        title: "古代地中海航海术与古典哲学注疏全集（修订珍藏本）",
        author: "林致远",
        chapter_count: 10,
        chapter_index: 2,
        snippet: "Quiet clarity emerged from long contemplation.",
      },
      {
        item_type: "article",
        book_id: null,
        doc_id: 103,
        title: "arxiv-2409.01234_deep_scholastic_commentary_final.pdf",
        author: "",
        snippet: "Reason illuminates the harbor.",
      },
    ];
    const catalogBooks = [
      ...readingItems.slice(0, 2).map((item, idx) => ({
        id: item.book_id,
        title: item.title,
        author: item.author,
        reading_state: "reading",
        progress_percent: 30 + idx * 15,
        chapters: [{ doc_id: item.doc_id }],
      })),
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: 20 + idx,
        title: `${idx % 2 === 0 ? "The " : ""}Chronicle of Study Volume ${idx + 1}`,
        author: `Author ${idx + 1}`,
        reading_state: "reading",
        progress_percent: 12 + idx * 5,
        chapters: [{ doc_id: 200 + idx }],
      })),
      {
        id: 40,
        title: "A Quiet Harbor",
        author: "M. Vale",
        reading_state: "unread",
        chapters: [{ doc_id: 240 }],
      },
      {
        id: 41,
        title: "1984",
        author: "George Orwell",
        reading_state: "finished",
        chapters: [{ doc_id: 241 }],
      },
    ];

    await page.route("**/api/progress/reading-now*", (route) =>
      route.fulfill({ json: { items: readingItems } }),
    );
    await page.route("**/api/documents/*/progress/excerpt", (route) =>
      route.fulfill({ json: { blocks: [{ id: "p1", text: excerpt }] } }),
    );
    let resurfaceStep = 0;
    await page.route("**/api/collections/resurface", (route) => {
      const req = route.request();
      if (req.method() === "POST") {
        const payload = req.postDataJSON?.() || {};
        if (payload.action === "snooze") {
          return route.fulfill({
            json: {
              enabled: true,
              interval_days: 3,
              item: null,
              reason: "30 天内暂不重温此条收藏。",
            },
          });
        }
        resurfaceStep += 1;
      }
      const quote =
        resurfaceStep === 0
          ? "Quiet clarity."
          : "It is only with the heart that one can see rightly; what is essential is invisible to the eye and remains forever true across the quiet desert sands.";
      return route.fulfill({
        json: {
          enabled: true,
          interval_days: 3,
          item: {
            id: 77 + resurfaceStep,
            doc_id: 101,
            book_title: "The Principles of Maritime Cartography",
            title: "Ch 3",
            quote,
          },
        },
      });
    });
    await page.route("**/api/library/books", (route) => route.fulfill({ json: catalogBooks }));
    await page.route("**/api/documents", (route) =>
      route.fulfill({
        json: [
          {
            id: 103,
            title: "arxiv-2409.01234_deep_scholastic_commentary_final.pdf",
            author: "",
            reading_state: "reading",
          },
        ],
      }),
    );
    await page.route("**/api/bookmarks", (route) => route.fulfill({ json: [] }));
    await page.route("**/api/notes", (route) =>
      route.fulfill({
        json: [
          {
            id: 601,
            doc_id: 101,
            book_id: 1,
            book_title: readingItems[0].title,
            title: "Chapter 3",
            quote: "Gentle lantern light drifted across the stone courtyard.",
            body: "安静的航海隐喻",
            created_at: "2026-06-02T00:00:00Z",
          },
        ],
      }),
    );
    await page.route("**/api/collections?*", (route) => {
      const url = new URL(route.request().url());
      const kind = url.searchParams.get("kind");
      if (kind === "word") {
        return route.fulfill({
          json: {
            items: [
              {
                id: 801,
                doc_id: 101,
                book_id: 1,
                book_title: "Maritime Cartography",
                title: "Ch 3",
                quote: "astrolabe",
                my_meaning: "星盘，古代航海测星仪",
                understood: true,
                created_at: "2026-06-02T00:00:00Z",
              },
              {
                id: 802,
                doc_id: 101,
                book_id: 1,
                book_title: "Maritime Cartography",
                title: "Ch 3",
                quote: "zenith",
                my_meaning: "天顶",
                understood: false,
                created_at: "2026-06-02T00:00:00Z",
              },
            ],
            total: 2,
          },
        });
      }
      return route.fulfill({
        json: {
          items: [
            {
              id: 501,
              doc_id: 101,
              book_id: 1,
              book_title: readingItems[0].title,
              title: "Chapter 3",
              quote: "Quiet voices discussed astronomy and maritime navigation.",
              my_meaning: "",
              created_at: "2026-06-01T00:00:00Z",
            },
          ],
          total: 1,
        },
      });
    });
    await page.route("**/api/stats/summary*", (route) =>
      route.fulfill({
        json: {
          days: 7,
          space: "standard",
          today_seconds: 1800,
          period_seconds: 5400,
          daily: [
            { date: "2026-12-07", seconds: 600 },
            { date: "2026-12-08", seconds: 900 },
            { date: "2026-12-09", seconds: 0 },
            { date: "2026-12-10", seconds: 1200 },
            { date: "2026-12-11", seconds: 300 },
            { date: "2026-12-12", seconds: 600 },
            { date: "2026-12-13", seconds: 1800 },
          ],
          top_books: [
            {
              item_type: "book",
              book_id: 1,
              doc_id: 101,
              title: readingItems[0].title,
              seconds: 3600,
              quote: "Gentle lantern light drifted across the stone courtyard.",
            },
          ],
        },
      }),
    );

    const assertPageInvariants = async () => {
      await expect
        .poll(async () =>
          page.evaluate(
            () =>
              document
                .getAnimations()
                .filter((anim) => anim.playState === "running").length,
          ),
        )
        .toBe(0);
      const metrics = await page.evaluate(() => {
        const html = document.documentElement;
        const body = document.body;
        const htmlStyle = getComputedStyle(html);
        return {
          htmlOverflowX: html.scrollWidth - html.clientWidth,
          bodyOverflowX: body.scrollWidth - body.clientWidth,
          htmlOverflowY: html.scrollHeight - html.clientHeight,
          cssOverflowX: htmlStyle.overflowX,
          cssOverflowY: htmlStyle.overflowY,
          runningAnimations: document
            .getAnimations()
            .filter((anim) => anim.playState === "running").length,
        };
      });
      expect(metrics.htmlOverflowX).toBeLessThanOrEqual(0);
      expect(metrics.bodyOverflowX).toBeLessThanOrEqual(0);
      expect(metrics.htmlOverflowY).toBeLessThanOrEqual(0);
      expect(["clip", "hidden"]).toContain(metrics.cssOverflowX);
      expect(["clip", "hidden"]).toContain(metrics.cssOverflowY);
      expect(metrics.runningAnimations).toBe(0);
    };

    // A1: Now
    await page.goto("/#/");
    await expect(page.locator(".now-list")).toBeVisible();
    await assertPageInvariants();

    const coverBounds = await page.evaluate(() =>
      [...document.querySelectorAll(".mini-cover")].map((cover) => {
        const box = cover.getBoundingClientRect();
        const title = cover.querySelector(".mini-cover-title")?.getBoundingClientRect();
        const author = cover.querySelector(".mini-cover-author")?.getBoundingClientRect();
        return {
          titleInside:
            !title ||
            (title.left >= box.left - 0.5 &&
              title.right <= box.right + 0.5 &&
              title.top >= box.top - 0.5 &&
              title.bottom <= box.bottom + 0.5),
          authorInside:
            !author ||
            (author.left >= box.left - 0.5 &&
              author.right <= box.right + 0.5 &&
              author.top >= box.top - 0.5 &&
              author.bottom <= box.bottom + 0.5),
        };
      }),
    );
    expect(coverBounds.length).toBeGreaterThanOrEqual(3);
    for (const item of coverBounds) {
      expect(item.titleInside).toBe(true);
      expect(item.authorInside).toBe(true);
    }

    const resurface = page.locator(".now-resurface");
    await expect(resurface).toBeVisible();
    const h0 = await resurface.evaluate((el) => el.getBoundingClientRect().height);
    await page.getByText("换一条").click();
    await expect(resurface.locator("blockquote")).toContainText("…");
    const h1 = await resurface.evaluate((el) => el.getBoundingClientRect().height);
    expect(Math.abs(h1 - h0)).toBeLessThanOrEqual(1);
    await page.locator("[data-resurface-snooze]").click();
    await expect(resurface).toContainText("30 天内暂不重温");
    const h2 = await resurface.evaluate((el) => el.getBoundingClientRect().height);
    expect(Math.abs(h2 - h0)).toBeLessThanOrEqual(1);

    // A2: Catalog
    await page.goto("/#/library");
    await expect(page.locator(".catalog-az button")).toHaveCount(27);
    await assertPageInvariants();
    const a2Index = await page.evaluate(() => {
      const pageBox = document.querySelector(".study-page-left").getBoundingClientRect();
      const buttons = [...document.querySelectorAll(".catalog-az button")];
      return {
        count: buttons.length,
        clipped: buttons.filter((b) => {
          const r = b.getBoundingClientRect();
          return (
            r.width <= 0 ||
            r.height <= 0 ||
            r.top < pageBox.top - 1 ||
            r.bottom > pageBox.bottom + 1 ||
            r.left < pageBox.left - 1 ||
            r.right > pageBox.right + 1
          );
        }).length,
      };
    });
    expect(a2Index).toEqual({ count: 27, clipped: 0 });

    // A3: Notes
    await page.goto("/#/notes");
    await expect(page.locator("#notes-search")).toBeVisible();
    await assertPageInvariants();

    // A4: Vocabulary
    await page.goto("/#/vocabulary");
    await expect(page.locator(".vocab-az button")).toHaveCount(26);
    await assertPageInvariants();
    const a4Index = await page.evaluate(() => {
      const pageBox = document.querySelector(".study-page-right").getBoundingClientRect();
      const buttons = [...document.querySelectorAll(".vocab-az button")];
      return {
        count: buttons.length,
        clipped: buttons.filter((b) => {
          const r = b.getBoundingClientRect();
          return (
            r.width <= 0 ||
            r.height <= 0 ||
            r.top < pageBox.top - 1 ||
            r.bottom > pageBox.bottom + 1 ||
            r.left < pageBox.left - 1 ||
            r.right > pageBox.right + 1
          );
        }).length,
      };
    });
    expect(a4Index).toEqual({ count: 26, clipped: 0 });

    // A5: Records
    await page.goto("/#/records");
    await expect(page.locator(".records-bar-col")).toHaveCount(7);
    await assertPageInvariants();
  });
}
