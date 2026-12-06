import { test, expect } from "@playwright/test";
import { enableAll, read, tools } from "./reader-helpers.js";

test("developer tools are hidden by default and toggled from profile settings", async ({
  request,
  page,
}) => {
  await enableAll(request);
  const doc = await (
    await request.post("/api/documents", {
      data: {
        title: "UX Separation Check",
        text: "Systematic theology seeks to articulate a coherent account of doctrine across centuries.",
      },
    })
  ).json();

  await page.goto("/#/");
  await expect(page.locator('aside.sidebar a[href="#/evidence"]')).toBeHidden();
  await expect(page.locator('aside.sidebar a[href="#/labs"]')).toBeHidden();
  await expect(page.locator("#article-grid .book-card").first()).toBeVisible();
  const gridBox = await page.locator("#article-grid").boundingBox();
  const welcomeBox = await page.locator(".welcome").boundingBox();
  expect(gridBox.y).toBeLessThan(440);
  expect(gridBox.y).toBeLessThan(welcomeBox.y);

  await read(page, doc.id);
  await tools(page, "more");
  await expect(page.locator("#tool-traces")).toBeVisible();
  await expect(page.locator('#tool-panel a[href="#/labs"]')).toBeHidden();

  // Turn on Developer Tools in Profile
  await page.goto("/#/profile");
  const toggle = page.locator("#dev-tools-enabled");
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect(page.locator('aside.sidebar a[href="#/evidence"]')).toBeVisible();
  await expect(page.locator('aside.sidebar a[href="#/labs"]')).toBeVisible();

  await read(page, doc.id);
  await tools(page, "more");
  await expect(page.locator('#tool-panel a[href="#/labs"]')).toBeVisible();
});

test("Space on focused word opens dictionary card and Escape clears selection", async ({
  request,
  page,
}) => {
  await enableAll(request);
  const doc = await (
    await request.post("/api/documents", {
      data: {
        title: "Keyboard & Selection UX",
        text: Array(15)
          .fill(
            "Prolegomena clarifies epistemological presuppositions before examining systematic theology and hermeneutics. Second sentence adds full paragraph context across doctrine.",
          )
          .join("\n\n"),
      },
    })
  ).json();

  await read(page, doc.id);
  const pageBefore = await page.locator("#reading-page-total").textContent();
  const word = page.locator("#article [data-word]").first();
  await word.focus();
  await page.keyboard.press(" ");
  await expect(page.locator(".annotation-pop")).toBeVisible();
  expect(await page.locator("#reading-page-total").textContent()).toBe(pageBefore);
  await page.keyboard.press("Escape");
  await expect(page.locator(".annotation-pop")).toBeHidden();

  // Select a whole paragraph -> lookup button hidden for long selection, Escape clears selection
  const firstFrag = page.locator("#article .source-fragment").first();
  await firstFrag.hover();
  await firstFrag.locator("[data-select-block]").click();
  await expect(page.locator("#reading-selection")).toBeVisible();
  await expect(page.locator('#reading-selection [data-selection-action="lookup"]')).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator("#reading-selection")).toBeHidden();
});
