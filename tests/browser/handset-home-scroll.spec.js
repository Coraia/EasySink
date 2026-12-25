import { test, expect } from "@playwright/test";

test("handset home stays put when 继续阅读 and 再次遇见 are dragged", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const prose = Array.from(
    { length: 6 },
    (_, idx) => `Paragraph ${idx + 1}: The quiet lantern light warmed every weathered harbor stone along the shore.`,
  ).join("\n\n");
  const created = await page.request.post("/api/documents", { data: { title: "Harbor Light", text: prose } });
  expect(created.ok()).toBeTruthy();
  const doc = await created.json();
  const detail = await (await page.request.get(`/api/documents/${doc.id}`)).json();
  const block = detail.blocks[0];
  const quote = "lantern";
  const start = block.text.indexOf(quote);
  await page.request.put(`/api/documents/${doc.id}/progress`, {
    data: {
      scroll_ratio: 0.2,
      anchor: { block_id: block.id, start: 0, end: 10, quote: block.text.slice(0, 10), version: detail.version },
    },
  });
  await page.request.post("/api/collections", {
    data: {
      doc_id: doc.id,
      kind: "word",
      anchor: { block_id: block.id, start, end: start + quote.length, quote, version: detail.version },
    },
  });

  await page.goto("/#/");
  await expect(page.locator(".now-leaf-kicker")).toHaveText("继续阅读");
  await expect(page.locator(".now-resurface")).toBeVisible();

  const before = await page.evaluate(() => {
    const book = document.querySelector(".study-book");
    const card = document.querySelector(".now-resurface").getBoundingClientRect();
    const tabs = document.querySelector(".study-tabs").getBoundingClientRect();
    return {
      bookTop: book.scrollTop,
      winY: window.scrollY,
      leafTop: Math.round(document.querySelector(".now-leaf").getBoundingClientRect().top),
      resurfaceBottom: Math.round(card.bottom),
      tabTop: Math.round(tabs.top),
      bookOverflow: book.scrollHeight - book.clientHeight,
    };
  });
  expect(before.bookOverflow).toBe(0);
  expect(before.resurfaceBottom).toBeLessThanOrEqual(before.tabTop);

  const cdp = await page.context().newCDPSession(page);
  for (const selector of [".now-leaf", ".now-resurface"]) {
    const box = await page.locator(selector).boundingBox();
    const x = box.x + 24;
    const y = box.y + box.height / 2;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] });
    for (const dy of [16, 36, 64, 96]) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - dy, id: 1 }] });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  await expect(page).toHaveURL(/#\/$/);

  const after = await page.evaluate(() => ({
    bookTop: document.querySelector(".study-book").scrollTop,
    winY: window.scrollY,
    leafTop: Math.round(document.querySelector(".now-leaf").getBoundingClientRect().top),
  }));
  expect(after).toEqual({ bookTop: 0, winY: 0, leafTop: before.leafTop });
});
