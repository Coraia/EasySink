import { test, expect } from "@playwright/test";

test("掌上之书 home: raised leaf, horizontal candidate belt, direct open transition (v1.5.3)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    window.easySinkHost = {
      getInsets: () => JSON.stringify({ top: 0, bottom: 0, left: 0, right: 0 }),
      consumePendingShare: () => "",
    };
  });

  const prose = (name) =>
    Array.from(
      { length: 10 },
      (_, idx) => `Chapter paragraph ${idx + 1}: The quiet lantern light of ${name} warmed every weathered harbor stone along the shore.`,
    ).join("\n\n");

  // Seed five books so the belt reliably overflows the viewport width even
  // though compact cover cards fit roughly three across.
  const ids = [];
  for (const title of ["Harbor Light Stories", "The Amber Archipelago", "Lanterns Over Still Water", "Tidebound Letters", "The Salt Meridian"]) {
    const res = await page.request.post("/api/documents", { data: { title, text: prose(title) } });
    expect(res.ok()).toBeTruthy();
    ids.push((await res.json()).id);
  }
  // Record progress on the first two so the reading list is populated.
  await page.request.post("/api/reading-log", { data: { doc_id: ids[0] } }).catch(() => {});
  await page.goto(`/#/read/${ids[0]}`);
  await expect(page.locator(".paged-reader").first()).toBeVisible();

  await page.goto("/#/");
  const stage = page.locator(".study-stage");
  await expect(stage).toHaveClass(/is-handset-home/);

  // The raised upright leaf renders the live paragraph and opens directly.
  const leaf = page.locator(".now-leaf");
  await expect(leaf).toBeVisible();
  await expect(leaf.locator(".now-leaf-bookmark")).toBeAttached();
  await expect(leaf.locator(".now-leaf-open")).toHaveText(/翻开/);
  await expect(leaf.locator(".now-leaf-body p").first()).toContainText(/quiet lantern light/);
  const leafDocId = await leaf.getAttribute("data-open-doc");
  expect(ids.map(String)).toContain(leafDocId);

  // Candidate belt: horizontal scrolling, left-aligned start, cover cards.
  const belt = page.locator(".now-list");
  await expect(belt).toBeVisible();
  const beltMetrics = await belt.evaluate((el) => ({
    overflowX: getComputedStyle(el).overflowX,
    flexDirection: getComputedStyle(el).flexDirection,
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(beltMetrics.flexDirection).toBe("row");
  expect(beltMetrics.overflowX).toBe("auto");
  expect(beltMetrics.scrollWidth).toBeGreaterThan(beltMetrics.clientWidth);

  // Belt starts flush at the left padding edge (no leading void).
  const firstCardLeft = await page.locator(".now-row").first().evaluate((el) => el.getBoundingClientRect().left);
  const beltLeft = await belt.evaluate((el) => el.getBoundingClientRect().left);
  expect(Math.abs(firstCardLeft - beltLeft - 16)).toBeLessThan(4);

  // Tapping the leaf navigates straight into the reader without a confirm stop.
  await leaf.click();
  await expect(page).toHaveURL(new RegExp(`#/read/${leafDocId}`));
  await expect(page.locator(".paged-reader").first()).toBeVisible();

  // Bookshelf keeps quick category filters at phone width.
  await page.goto("/#/library");
  const filterBar = page.locator("[data-cat-filter]").first();
  await expect(filterBar).toBeVisible();
  await page.locator('[data-cat-filter="reading"]').click();
  await expect(page.locator('[data-cat-filter="reading"]')).toHaveClass(/is-active|active/);
});
