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

test("desktop suppresses viewport swipes and browser menus, not scrolling or editing", async ({ page }) => {
  await page.addInitScript(() => { window.wiseReaderDesktop = { nativeTrackpad: true }; });
  await page.goto("/#/");
  await expect(page.locator(".study-book")).toBeVisible();
  const result = await page.evaluate(() => {
    const tab = document.querySelector(".study-tab");
    const options = { bubbles: true, cancelable: true };
    const menu = el => el.dispatchEvent(new MouseEvent("contextmenu", options));
    const wheel = (deltaX, deltaY) => tab.dispatchEvent(new WheelEvent("wheel", { ...options, deltaX, deltaY }));
    return {
      bounce: getComputedStyle(document.documentElement).overscrollBehaviorX,
      horizontal: wheel(80, 2), vertical: wheel(2, 80),
      menu: menu(tab), edit: menu(document.querySelector("#shelf-search")),
    };
  });
  expect(result).toEqual({ bounce: "none", horizontal: false, vertical: true, menu: false, edit: true });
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
    await expect(page.locator(".notes-entry").first()).toBeVisible();
  }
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
