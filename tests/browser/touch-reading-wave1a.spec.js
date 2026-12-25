import { test, expect } from "@playwright/test";
import { enableAll, pageIndex } from "./reader-helpers.js";

test.describe("Wave 1a touch reading fixes & word-card gloss dust", () => {
  test("clampCurlDy bounds portrait curl skew by page width and prevents pixel-unit explosion", async ({ page }) => {
    await page.goto("/#/");
    const result = await page.evaluate(async () => {
      const { clampCurlDy } = await import("/static/reading-gesture-policy.js");
      const { paperForPointer } = await import("/static/paper-model.js");
      const w = 360;
      const h = 760;
      const smallDy = clampCurlDy(10 * 0.65, w, h);
      const hugeDy = clampCurlDy(500, w, h);
      const negHugeDy = clampCurlDy(-500, w, h);
      const maxExpected = (w * Math.tan((20 * Math.PI) / 180)) / h;
      const foldSmall = paperForPointer(w, h, 0.35, 0.55, smallDy);
      const foldHuge = paperForPointer(w, h, 0.35, 0.55, hugeDy);
      return { smallDy, hugeDy, negHugeDy, maxExpected, foldSmall, foldHuge };
    });

    expect(result.smallDy).toBeGreaterThan(0);
    expect(result.smallDy).toBeLessThan(0.02);
    expect(result.hugeDy).toBeCloseTo(result.maxExpected, 5);
    expect(result.negHugeDy).toBeCloseTo(-result.maxExpected, 5);
    expect(Math.abs(result.foldSmall.y - result.foldSmall.requested.y)).toBeLessThan(2);
    expect(Math.abs(result.foldHuge.requested.y - (0.55 - 0.5) * 760)).toBeLessThanOrEqual(
      360 * Math.tan((20 * Math.PI) / 180) + 1,
    );
  });

  test("touch swipe respects deadzone, edge-grip does not hijack touch, and caption tap opens HUD without double-toggle", async ({
    browser,
    request,
  }) => {
    await enableAll(request);
    const prose = Array.from(
      { length: 24 },
      (_, idx) =>
        `Section ${idx + 1}: Serendipity and perspicacity reward patient readers who examine every nuanced argument carefully across the quiet chapter.`,
    ).join("\n\n");
    const doc = await (
      await request.post("/api/documents", {
        data: { title: "Wave 1a Touch Verification", text: prose },
      })
    ).json();

    const context = await browser.newContext({
      viewport: { width: 393, height: 852 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto(`/#/read/${doc.id}`);
    await expect(page.locator(".paged-reader .page-leaf").first()).toBeVisible();
    await expect(page.locator("#reading-page-total")).toContainText("/");
    await expect(page.locator(".reader")).toHaveAttribute("data-chrome", "closed");

    const client = await context.newCDPSession(page);
    const initialIdx = await pageIndex(page);

    // 1. Small 12px horizontal jitter must NOT flip the page.
    await client.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: 260, y: 400, id: 1 }],
    });
    await client.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: 248, y: 402, id: 1 }],
    });
    await client.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await page.waitForTimeout(120);
    expect(await pageIndex(page)).toBe(initialIdx);

    // 2. Deliberate horizontal swipe across #reading-stage turns to page 2.
    await client.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: 330, y: 420, id: 2 }],
    });
    for (const x of [305, 260, 200, 140, 80]) {
      await client.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y: 424, id: 2 }],
      });
      await page.waitForTimeout(16);
    }
    await client.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await expect.poll(() => pageIndex(page)).toBe(initialIdx + 1);

    // 3. Tapping bottom caption title/page strip opens HUD and does NOT immediately double-toggle closed.
    const captionTitle = await page.locator(".reader-page-caption .caption-title").boundingBox();
    expect(captionTitle).toBeTruthy();
    const cx = Math.round(captionTitle.x + Math.min(24, captionTitle.width / 2));
    const cy = Math.round(captionTitle.y + captionTitle.height / 2);
    await client.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: cx, y: cy, id: 3 }],
    });
    await client.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await page.waitForTimeout(220);
    await expect(page.locator(".reader")).toHaveAttribute("data-chrome", "open");
    await expect(page.locator("#reader-chrome")).toBeVisible();

    expect(errors).toEqual([]);
    await context.close();
  });

  test("dictionary card '认识' button triggers gloss-dust particle canvas", async ({ page, request }) => {
    await enableAll(request);
    const doc = await (
      await request.post("/api/documents", {
        data: {
          title: "Word Card Dust Sample",
          text: "Serendipity and perspicacity accompanied the intrepid scholars across the archipelago while quiet curiosity illuminated every obscure manuscript.",
        },
      })
    ).json();

    await page.goto(`/#/read/${doc.id}`);
    await expect(page.locator(".page-leaf [data-annotation]").first()).toBeVisible();

    await page.evaluate(() => {
      window.__dustCanvasesSeen = 0;
      const obs = new MutationObserver((records) => {
        for (const rec of records) {
          for (const node of rec.addedNodes) {
            if (node instanceof Element && node.classList.contains("gloss-dust-canvas")) {
              window.__dustCanvasesSeen += 1;
            }
          }
        }
      });
      obs.observe(document.body, { childList: true, subtree: true });
    });

    await page.locator(".page-leaf [data-annotation]").first().click();
    await expect(page.locator(".annotation-pop")).toBeVisible();
    const knownBtn = page.locator('.annotation-pop [data-usage-action="known"]');
    await expect(knownBtn).toBeEnabled();
    await knownBtn.click();
    await expect(knownBtn).toHaveAttribute("aria-pressed", "true");
    await expect
      .poll(async () => page.evaluate(() => window.__dustCanvasesSeen))
      .toBeGreaterThan(0);
  });
});
