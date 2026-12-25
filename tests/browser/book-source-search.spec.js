import { test, expect } from "@playwright/test";

test("unified mobile book search ranks editions, imports with quality audit & 1-5 star rating, and Android share file works", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 873 });
  await page.addInitScript(() => {
    window.easySinkHost = {
      getInsets: () => JSON.stringify({ top: 40, bottom: 24, left: 0, right: 0 }),
      speak: () => {},
      stopSpeech: () => {},
      speechReady: () => true,
      setThemeColor: () => {},
      setImmersive: () => {},
      isVolumePaging: () => true,
      setVolumePaging: () => {},
      consumePendingShare: () => "",
      isOnboardingDone: () => true,
      setOnboardingDone: () => {},
    };
  });

  // Deterministic mocked unified search, health probe & source import endpoints for offline CI.
  await page.route("**/api/sources/health*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        all_ok: false,
        any_ok: true,
        proxy_configured: false,
        sources: {
          standard_ebooks: { ok: true, label: "Standard Ebooks", host: "standardebooks.org", latency_ms: 210, error_kind: "" },
          ccel: { ok: false, label: "CCEL", host: "www.ccel.org", latency_ms: null, error_kind: "timeout" },
          gutenberg: { ok: true, label: "Gutenberg", host: "www.gutenberg.org", latency_ms: 340, error_kind: "" },
        },
      }),
    }),
  );

  await page.route("**/api/sources/search*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        query: "Systematic Theology Berkhof",
        sources: {
          standard_ebooks: { ok: true, count: 0 },
          ccel: { ok: true, count: 2 },
          gutenberg: { ok: true, synced: false, count: 0 },
        },
        results: [
          {
            source_id: "ccel",
            source_label: "CCEL 经典书库",
            edition_key: "berkhof/systematictheology",
            title: "Systematic Theology",
            author: "Louis Berkhof",
            format_kind: "native_epub",
            format_label: "权威 EPUB",
            quality_tier: 2,
            relevance: 96,
            recommended: true,
            existing_book_id: null,
            local_rating: null,
            quality_summary: "",
          },
          {
            source_id: "ccel",
            source_label: "CCEL 经典书库",
            edition_key: "hodge/theology1",
            title: "Systematic Theology - Volume I",
            author: "Charles Hodge",
            format_kind: "native_epub",
            format_label: "权威 EPUB",
            quality_tier: 2,
            relevance: 62,
            recommended: false,
            existing_book_id: null,
            local_rating: null,
            quality_summary: "",
          },
        ],
      }),
    }),
  );

  let createdBookId = null;
  let sharedBookId = null;
  let progressPolls = 0;
  try {
    await page.route("**/api/sources/import-progress*", (route) => {
      progressPolls += 1;
      const payload =
        progressPolls === 1
          ? { stage: "downloading", percent: 42, label: "正在下载 EPUB · 0.6 / 1.4 MB", bytes_done: 600000, bytes_total: 1400000 }
          : { stage: "importing", percent: 84, label: "正在解析章节并入库 · 52 / 93 章", chapters_done: 52, chapters_total: 93 };
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(payload),
      });
    });

    await page.route("**/api/sources/import", async (route) => {
      // Hold briefly so the real progress bar renders downloading + importing stages.
      await new Promise((r) => setTimeout(r, 450));
      // Create a real book via local /api/import so #/book/:id and /api/books/:id/edition-rating hit real SQLite!
      const md = "# Systematic Theology\n\nWorks on dogmatic or systematic theology generally begin with the doctrine of God.";
      const imp = await page.request.post("/api/import", {
        multipart: {
          file: {
            name: "systematic-theology.md",
            mimeType: "text/markdown",
            buffer: Buffer.from(md, "utf-8"),
          },
        },
      });
      const impBody = await imp.json();
      createdBookId = impBody.book_id;
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...impBody,
          title: "Systematic Theology",
          author: "Louis Berkhof",
          source_id: "ccel",
          edition_key: "berkhof/systematictheology",
          format_kind: "native_epub",
          format_label: "权威 EPUB",
          quality: {
            chapter_count: impBody.chapters.length,
            word_count: 15,
            noise_ratio: 0,
            quality_score: 96,
            quality_summary: "1 章 · 15 词 · 排版清晰",
            rating: null,
            rating_note: "",
          },
        }),
      });
    });

    await page.goto("/#/", { waitUntil: "networkidle" });
    await page.locator("#new-reading").click();
    await expect(page.locator("#book-search-input")).toBeVisible();
    // When usable sources are ready, #book-source-health stays quietly hidden (zero plumbing banners).
    await expect(page.locator("#book-source-health")).toBeHidden();
    await page.locator("#book-source-plugins-toggle").click();
    await expect(page.locator("#book-source-plugins-panel")).toBeVisible();
    await expect(page.locator("#book-source-plugins-panel")).toContainText("书源设置");
    await expect(page.locator("#book-source-plugins-panel")).not.toContainText(/Tailscale|Exit Node|代理/i);
    await expect(page.locator("#source-plugin-url")).toBeVisible();
    await page.locator("#book-source-plugins-toggle").click();
    await expect(page.locator("#book-source-plugins-panel")).toBeHidden();
    await page.fill("#book-search-input", "Systematic Theology Berkhof");
    await page.locator("#book-search-btn").click();

    const cards = page.locator(".book-source-card");
    await expect(cards).toHaveCount(2);
    await expect(cards.first()).toContainText("推荐");
    await expect(cards.first()).toContainText("参考 ★★★★☆");
    await expect(cards.first()).toContainText("Louis Berkhof");

    await cards.first().locator("button[data-source-import]").click();
    // Progress bar & cancel button must appear immediately and advance with backend polling.
    await expect(page.locator(".book-source-progress")).toBeVisible();
    await expect(page.locator("[data-source-cancel]")).toBeVisible();
    await expect(page.locator(".book-source-progress-pct")).toContainText(/%/);
    await expect(page.locator(".book-source-done")).toBeVisible({ timeout: 8000 });
    expect(progressPolls).toBeGreaterThanOrEqual(1);
    await expect(page.locator(".book-source-done")).toContainText("本机体检");

    // Rate 5 stars through the real backend SQLite endpoint!
    await page.locator('.book-source-done [data-star="5"]').click();
    await expect(page.locator(".book-source-done .edition-stars-label")).toHaveText("已评 5 星");

    // Clicking "开始阅读" opens Chapter 1 directly; book detail preserves quality & rating card.
    const bookId = await page.locator("[data-open-imported]").getAttribute("data-open-imported");
    await page.locator("[data-open-imported]").click();
    await expect.poll(() => page.evaluate(() => location.hash)).toMatch(/^#\/read\/\d+/);
    await page.goto(`/#/book/${bookId}`);
    await expect(page.locator("#edition-quality-card")).toBeVisible();
    await expect(page.locator("#edition-quality-card .edition-stars-label")).toHaveText("已评 5 星");
    await expect(page.locator("#edition-switch-btn")).toBeVisible();

    // Verify fixed Android Share file intent reaches #upload-file and imports cleanly.
    await page.goto("/#/", { waitUntil: "networkidle" });
    const sharedInfo = await page.evaluate(async () => {
      const b64 = btoa("Grace and truth came through Jesus Christ.");
      window.__easySinkReceiveShare({
        filename: "android-shared-file.txt",
        mimeType: "text/plain",
        base64: b64,
      });
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 150));
        const books = await (await fetch("/api/library/books")).json();
        const hit = books.find((b) => (b.title || "").includes("android-shared-file"));
        if (hit) return hit.id;
      }
      return null;
    });
    sharedBookId = sharedInfo;
    expect(sharedBookId).toBeTruthy();
  } finally {
    for (const bid of [createdBookId, sharedBookId]) {
      if (bid) await page.request.delete(`/api/library/books/${bid}`);
    }
  }
});
