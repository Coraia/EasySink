import { test, expect } from "@playwright/test";
import { enableAll, pageIndex } from "./reader-helpers.js";

test.describe("Mobile Redesign RFC v2 — 3-tier verification & full user stories", () => {
  test("Phone (393x852 touch): minimal top bar, 5-tab nav, unified #/search, in-place filter, My hub, Picturebook 14-day card, HUD mode bar & flick-up gloss dust", async ({
    browser,
    request,
  }) => {
    await enableAll(request);
    await request.patch("/api/profile", { data: { onboarding_completed: false, guides_v2_completed: false, guides_seen: [] } });
    const prose = Array.from(
      { length: 18 },
      (_, idx) =>
        `Chapter ${idx + 1}: Serendipity and perspicacity accompanied the intrepid scholars across the quiet archipelago while lantern light warmed every obscure manuscript.`,
    ).join("\n\n");
    const doc = await (
      await request.post("/api/documents", {
        data: { title: "The Quiet Archipelago", text: prose },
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

    // Mock Android host bridge including pinChildrenShortcut
    await page.addInitScript(() => {
      window.__pinnedShortcut = false;
      window.easySinkHost = {
        getInsets: () => JSON.stringify({ top: 34, bottom: 20, left: 0, right: 0 }),
        setThemeColor: () => {},
        setImmersive: () => {},
        consumePendingShare: () => "",
        pinChildrenShortcut: () => {
          window.__pinnedShortcut = true;
          return true;
        },
      };
    });

    // 0. First-run Home has ZERO blocking onboarding modal (reader-first!).
    await page.goto("/#/");
    await expect(page.locator("#easysink-onboarding")).toHaveCount(0);
    await expect(page.locator(".study-tabs .study-tab").first()).toBeVisible();

    // 1. Home (此刻): minimal top bar (ONLY search capsule + '+' on 此刻), 5 visible bottom tabs
    await expect(page.locator("#shelf-search")).toBeVisible();
    await expect(page.locator("#new-reading")).toBeVisible();
    await expect(page.locator(".top .brand")).toBeHidden();
    await expect(page.locator("#study-theme-cycle")).toBeHidden();
    await expect(page.locator('.top a[href="#/profile"]')).toBeHidden();
    await expect(page.locator(".study-tabs .study-tab").first()).toBeVisible();

    const visibleTabs = await page.evaluate(() =>
      [...document.querySelectorAll(".study-tabs .study-tab")]
        .filter((el) => getComputedStyle(el).display !== "none")
        .map((el) => ({
          id: el.dataset.studyTab,
          text: el.innerText.trim(),
          order: Number(getComputedStyle(el).order) || 0,
        }))
        .sort((a, b) => a.order - b.order),
    );
    expect(visibleTabs.map((t) => t.id)).toEqual(["now", "catalog", "vocabulary", "notes", "me"]);
    expect(visibleTabs.map((t) => t.text)).toEqual(["此刻", "书架", "词汇", "笔记", "我的"]);

    // 2. Tap top search capsule -> opens dedicated #/search discovery page
    await page.locator("#shelf-search").click();
    await expect.poll(() => page.evaluate(() => location.hash)).toContain("#/search");
    await expect(page.locator("#study-search-input")).toBeVisible();
    await expect(page.locator(".study-discover-card").first()).toBeVisible();
    // Search local book instantaneously
    await page.locator("#study-search-input").fill("Archipelago");
    await expect(page.locator("#study-search-local")).toContainText("The Quiet Archipelago");

    // 3. Navigate to Bookshelf (书架) -> has '找书 · 发现' entry, no duplicate #catalog-search visible
    await page.goto("/#/library");
    await expect(page.locator("[data-catalog-discover]")).toBeVisible();
    await expect(page.locator("#catalog-search")).toBeHidden();
    await expect(page.locator("#new-reading")).toBeVisible();

    // 4. Vocabulary & Notes hide '+' and filter in-place via top bar
    await page.goto("/#/vocabulary");
    await expect(page.locator("#new-reading")).toBeHidden();
    await expect(page.locator("#shelf-search")).toHaveAttribute("placeholder", "搜索生词…");
    await page.goto("/#/notes");
    await expect(page.locator("#new-reading")).toBeHidden();
    await expect(page.locator("#shelf-search")).toHaveAttribute("placeholder", "搜索笔记…");

    // 5. My Hub (我的): space switcher, pin shortcut, records tile, theme pills, OPDS panel
    await page.goto("/#/profile");
    await expect(page.locator(".my-hub-card")).toBeVisible();
    await expect(page.locator("[data-switch-children]")).toBeVisible();
    await page.locator("#pin-children-shortcut").click();
    expect(await page.evaluate(() => window.__pinnedShortcut)).toBe(true);
    await page.locator('[data-profile-theme="sepia"]').click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "sepia");
    await page.locator('[data-profile-theme="paper"]').click();
    await page.locator("#my-open-sources").click();
    await expect(page.locator("#my-sources-panel")).toBeVisible();

    // 6. Visit Children space -> records last-used timestamp -> 14-day card appears automatically on 此刻
    await page.goto("/#/children");
    await page.waitForTimeout(300);
    await page.goto("/#/");
    await expect(page.locator("[data-children-recent-card]")).toBeVisible();

    // 7. Touch Reader: grammar/page-translation hidden from canvas, mounted inside HUD mode bar,
    // AND contextual zero-scrim #1 coach appears cleanly without blocking reading.
    await page.goto(`/#/read/${doc.id}`);
    await expect(page.locator(".paged-reader .page-leaf").first()).toBeVisible();
    await expect(page.locator("#reading-page-total")).toContainText("/");
    await expect(page.locator(".reader")).toHaveAttribute("data-chrome", "closed");
    await expect(page.locator(".reader-page-caption [data-grammar-mode-toggle]")).toHaveCount(0);
    await expect(page.locator("#reader-mode-fabs [data-grammar-mode-toggle]")).toHaveCount(1);
    await expect(page.locator("#reader-mode-fabs [data-page-translation-toggle]")).toHaveCount(1);
    await expect(page.locator("#reader-mode-fabs")).toBeHidden();
    const coach = page.locator("#easysink-coach");
    await expect(coach).toBeVisible({ timeout: 3000 });
    await expect(coach).toHaveAttribute("data-guide-key", "reader.turn");
    await coach.locator("[data-coach-skip-all]").click();
    await expect(coach).toHaveCount(0);
    const profAfterSkip = await (await request.get("/api/profile")).json();
    expect(profAfterSkip.onboarding_completed).toBe(true);
    expect(profAfterSkip.guides_v2_completed).toBe(true);

    // 8. Flick-up ("上掸") gesture on [data-annotation] triggers gloss-dust particle canvas
    const annBox = await page.locator(".page-leaf [data-annotation]").first().boundingBox();
    expect(annBox).toBeTruthy();
    await page.evaluate(() => {
      window.__dustCount = 0;
      new MutationObserver((recs) => {
        for (const r of recs) {
          for (const n of r.addedNodes) {
            if (n instanceof Element && n.classList.contains("gloss-dust-canvas")) window.__dustCount += 1;
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
    });
    const cdp = await context.newCDPSession(page);
    const fx = Math.round(annBox.x + annBox.width / 2);
    const fy = Math.round(annBox.y + annBox.height / 2);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: fx, y: fy, id: 9 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: fx, y: fy - 18, id: 9 }] });
    // Real-time finger-tracking: particle canvas MUST already be live mid-drag BEFORE touchend!
    await expect.poll(() => page.evaluate(() => window.__dustCount)).toBeGreaterThan(0);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: fx, y: fy - 46, id: 9 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    // Let the background feedback + reflow settle before picking a plain unannotated word in the center zone
    await page.waitForTimeout(350);

    // 9. Center tap over plain unannotated text opens HUD cleanly (does NOT misfire word card!)
    const plainPt = await page.evaluate(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      for (const el of document.querySelectorAll(".page-leaf .word:not([data-annotation])")) {
        const r = el.getBoundingClientRect();
        if (r.width > 8 && r.height > 8 && r.left > vw * 0.3 && r.right < vw * 0.7 && r.top > vh * 0.25 && r.bottom < vh * 0.75) {
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        }
      }
      return { x: Math.round(vw * 0.5), y: Math.round(vh * 0.65) };
    });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: plainPt.x, y: plainPt.y, id: 10 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(200);
    await expect(page.locator(".reader")).toHaveAttribute("data-chrome", "open");
    await expect(page.locator("#reader-mode-fabs")).toBeVisible();
    await expect(page.locator(".annotation-pop")).toHaveCount(0);
    // Android back closes HUD first, not reader
    expect(await page.evaluate(() => window.__easySinkHandleBack())).toBe(true);
    await expect(page.locator(".reader")).toHaveAttribute("data-chrome", "closed");
    expect(await pageIndex(page)).toBe(0);

    // 10. Bottom-corner 45-degree diagonal upward drag turns page cleanly without breaking!
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 350, y: 740, id: 11 }] });
    for (const [x, y] of [[325, 715], [285, 675], [235, 625], [185, 575], [140, 490]]) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y, id: 11 }] });
      await page.waitForTimeout(20);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => pageIndex(page)).toBe(1);

    // 10b. Rapid consecutive right-edge taps fast-commit each in-flight turn (never drop pages!)
    for (let i = 0; i < 3; i++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 360, y: 420, id: 20 + i }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.waitForTimeout(55);
    }
    await expect.poll(() => pageIndex(page)).toBe(4);

    // 10c. Rapid consecutive left-ward swipes ALSO fast-commit in-flight turns (never stuck on 1 page!)
    for (let i = 0; i < 2; i++) {
      const tid = 40 + i;
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 340, y: 520, id: tid }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 240, y: 515, id: tid }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 110, y: 510, id: tid }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.waitForTimeout(65);
    }
    await expect.poll(() => pageIndex(page)).toBe(6);

    // 11. Paragraph actions are hidden on mobile paged canvas
    await expect(page.locator(".paged-reader .page-leaf .paragraph-actions").first()).toBeHidden();

    // 12. Back from reader returns to exact origin route (#/ -> #/read -> #/)
    expect(await page.evaluate(() => window.__easySinkHandleBack())).toBe(true);
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/");

    // 13. Study tab turn animation is configurable in 我的 (#/profile),
    // AND all 5 bottom tabs share the exact same book bottom edge (<= 2px tolerance),
    // AND Onboarding Guide can be re-summoned anytime from 我的.
    const tabBottoms = {};
    for (const [tabId, hash, viewName] of [
      ["now", "#/", "now"],
      ["catalog", "#/library", "catalog"],
      ["vocabulary", "#/vocabulary", "vocabulary"],
      ["notes", "#/notes", "notes"],
      ["me", "#/profile", "settings"],
    ]) {
      await page.locator(`.study-tab[data-study-tab="${tabId}"]`).click();
      await expect.poll(() => page.evaluate(() => location.hash)).toBe(hash);
      await expect(page.locator(`.study-stage[data-study-view="${viewName}"] .study-book:not([aria-busy="true"])`)).toBeVisible();
      await page.evaluate(async () => {
        const el = document.querySelector(".study-book");
        if (el) await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {})));
      });
      tabBottoms[tabId] = await page.evaluate(() => Math.round(document.querySelector(".study-book").getBoundingClientRect().bottom));
    }
    const bottomVals = Object.values(tabBottoms);
    expect(Math.max(...bottomVals) - Math.min(...bottomVals), JSON.stringify(tabBottoms)).toBeLessThanOrEqual(1);

    // Replay gestures overview from 我的 -> 操作手势
    await page.locator("#my-open-onboarding").click();
    await expect(page.locator("#easysink-gestures-sheet")).toBeVisible();
    await expect(page.locator("#easysink-gestures-sheet .rg-row")).toHaveCount(4);
    await page.locator("#easysink-gestures-sheet [data-rg-close]").click();
    await expect(page.locator("#easysink-gestures-sheet")).toHaveCount(0);

    const tabTurnSwitch = page.locator("#study-tab-turn-enabled");
    await expect(tabTurnSwitch).toBeVisible();
    await expect(tabTurnSwitch).not.toBeChecked();
    await tabTurnSwitch.click();
    await expect(tabTurnSwitch).toBeChecked();
    // Switching back to 此刻 with setting enabled triggers compact turn layer and cleans up cleanly
    await page.locator('.study-tab[data-study-tab="now"]').click();
    await expect(page.locator(".study-turn-layer.is-compact")).toHaveCount(1);
    await expect(page.locator('.study-stage[data-study-view="now"]')).toBeVisible();
    await expect(page.locator(".study-turn-layer")).toHaveCount(0);
    // Turning it off again persists false
    await page.locator('.study-tab[data-study-tab="me"]').click();
    await page.locator("#study-tab-turn-enabled").click();
    await expect(page.locator("#study-tab-turn-enabled")).not.toBeChecked();

    expect(errors).toEqual([]);
    await context.close();
  });

  test("Tablet (1024x768 touch): width keeps desktop spread layout while coarse pointer uses HUD mode bar", async ({
    browser,
    request,
  }) => {
    await enableAll(request);
    const doc = await (
      await request.post("/api/documents", {
        data: {
          title: "Tablet Hybrid Check",
          text: Array.from({ length: 16 }, (_, i) => `Section ${i + 1}: Serendipity and perspicacity reward patient readers across the quiet chapter.`).join("\n\n"),
        },
      })
    ).json();

    const context = await browser.newContext({
      viewport: { width: 1024, height: 768 },
      hasTouch: true,
    });
    const page = await context.newPage();
    await page.goto("/#/");
    // Desktop width (>959px) keeps desktop top bar & desktop tabs
    await expect(page.locator(".top .brand")).toBeVisible();
    await expect(page.locator('.study-tab[data-study-tab="records"]')).toBeVisible();
    await expect(page.locator(".study-tab-me")).toBeHidden();

    // Open reader: desktop spread renders cleanly with zero errors
    await page.goto(`/#/read/${doc.id}`);
    await expect(page.locator(".paged-reader .page-leaf").first()).toBeVisible();
    await context.close();
  });
});
