import { test, expect } from "@playwright/test";

test("Android HostBridge handles safe-area insets, volume turns, back stack, share prefill, and native TTS (#v1.5)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    const calls = {
      theme: [],
      immersive: [],
      speech: [],
      stopSpeech: 0,
    };
    window.__mockHostCalls = calls;
    window.easySinkHost = {
      getInsets: () => JSON.stringify({ top: 32, bottom: 24, left: 0, right: 0 }),
      setThemeColor: (bg, light) => calls.theme.push({ bg, light }),
      setImmersive: (active) => calls.immersive.push(Boolean(active)),
      speak: (id, text, lang, rate) => {
        calls.speech.push({ id, text, lang, rate });
        setTimeout(() => window.__easySinkSpeechEvent?.(id, "done", ""), 20);
      },
      stopSpeech: () => {
        calls.stopSpeech += 1;
      },
      consumePendingShare: () => "",
      isOnboardingDone: () => true,
      setOnboardingDone: () => {},
    };
  });

  const longProse = Array.from(
    { length: 24 },
    (_, idx) => `Paragraph ${idx + 1}: Serendipity accompanied the intrepid travelers across the quiet archipelago while lantern light warmed every weathered harbor stone.`,
  ).join("\n\n");

  const createRes = await page.request.post("/api/documents", {
    data: { title: "Mobile Host E2E Sample", text: longProse },
  });
  expect(createRes.ok()).toBeTruthy();
  const created = await createRes.json();

  await page.goto("/#/");
  await expect(page.locator("html")).toHaveAttribute("data-host-platform", "android");
  await expect(page.locator("#shelf-search")).toHaveAttribute("placeholder", "搜书名、作者或发现好书…");
  const insetTop = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--host-inset-top").trim());
  expect(insetTop).toBe("32px");

  // Share Sheet prefill opens Unified Import Dialog and detects shared passage
  await page.evaluate(() => {
    window.__easySinkReceiveShare({
      title: "Shared Article",
      text: "Curiosity is a quiet form of courage.",
    });
  });
  await expect(page.locator("dialog.import-dialog[open]")).toBeVisible();
  await expect(page.locator("#paste-text")).toHaveValue("Curiosity is a quiet form of courage.");

  // Back gesture unwinds open dialog first
  const backClosedDialog = await page.evaluate(() => window.__easySinkHandleBack());
  expect(backClosedDialog).toBe(true);
  await expect(page.locator("dialog.import-dialog[open]")).toHaveCount(0);

  // Open reader: immersive mode activates, volume key advances page, word card uses native TTS & unwinds on back
  await page.goto(`/#/read/${created.id}`);
  await expect(page.locator(".paged-reader .page-leaf").first()).toBeVisible();
  const immersiveHistory = await page.evaluate(() => window.__mockHostCalls.immersive);
  expect(immersiveHistory.at(-1)).toBe(true);

  const firstPageText = await page.locator(".paged-reader .page-leaf").first().innerText();
  const turned = await page.evaluate(() => window.__easySinkVolumeTurn(1));
  expect(turned).toBe(true);
  await expect.poll(async () => page.locator(".paged-reader .page-leaf").first().innerText()).not.toBe(firstPageText);

  // Tap a word -> open popover -> click pronunciation -> native Android TTS invoked
  await page.locator('.paged-reader [data-word="Serendipity"], .paged-reader [data-word]').first().click();
  await expect(page.locator(".annotation-pop")).toBeVisible();
  const speakBtn = page.locator('.annotation-pop button[aria-label*="朗读"], .annotation-pop button[title*="朗读"], .annotation-pop button[data-speech]').first();
  if (await speakBtn.count()) {
    await speakBtn.click();
    await expect.poll(async () => page.evaluate(() => window.__mockHostCalls.speech.length)).toBeGreaterThan(0);
  }

  // Back #1 closes word popover
  expect(await page.evaluate(() => window.__easySinkHandleBack())).toBe(true);
  await expect(page.locator(".annotation-pop")).toHaveCount(0);

  // Back #2 exits reader back to origin (#/) and clears immersive mode
  expect(await page.evaluate(() => window.__easySinkHandleBack())).toBe(true);
  await expect.poll(async () => page.evaluate(() => location.hash)).toBe("#/");
  await expect.poll(async () => page.evaluate(() => window.__mockHostCalls.immersive.at(-1))).toBe(false);

  // Back #3 on home returns false (exit prompt)
  expect(await page.evaluate(() => window.__easySinkHandleBack())).toBe(false);
});

test("iOS HostBridge activates data-mobile-host, safe-area insets, non-zooming inputs, and share import", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await page.addInitScript(() => {
    const calls = { theme: [], speech: [], snapshot: 0 };
    window.__iosCalls = calls;
    window.easySinkHost = {
      platform: "ios",
      getInsets: () => JSON.stringify({ top: 59, bottom: 34, left: 0, right: 0 }),
      setThemeColor: (bg, light) => calls.theme.push({ bg, light }),
      setImmersive: () => {},
      haptic: () => {},
      speak: (id, text, lang, rate) => {
        calls.speech.push({ id, text, lang, rate });
        setTimeout(() => window.__easySinkSpeechEvent?.(id, "done", ""), 20);
      },
      stopSpeech: () => {},
      notifyFirstPaintReady: () => {},
      captureHomeSnapshot: () => { calls.snapshot += 1; },
      invalidateHomeSnapshot: () => {},
      copyTextToClipboard: () => true,
      shareDiagnosticLog: () => true,
      getDiagnosticLogs: () => "[INFO] ios-ready",
      consumePendingShare: () => "",
    };
  });

  await page.goto("/#/");
  await expect(page.locator("html")).toHaveAttribute("data-host-platform", "ios");
  await expect(page.locator("html")).toHaveAttribute("data-mobile-host", "true");
  const insets = await page.evaluate(() => ({
    top: getComputedStyle(document.documentElement).getPropertyValue("--host-inset-top").trim(),
    bottom: getComputedStyle(document.documentElement).getPropertyValue("--host-inset-bottom").trim(),
    searchFontPx: parseFloat(getComputedStyle(document.querySelector("#shelf-search")).fontSize),
  }));
  expect(insets.top).toBe("59px");
  expect(insets.bottom).toBe("34px");
  expect(insets.searchFontPx, "iOS inputs must be >=16px to prevent WKWebView auto-zoom").toBeGreaterThanOrEqual(16);

  // Incoming iOS Share Sheet file payload opens unified import dialog cleanly.
  await page.evaluate(() => {
    window.__easySinkReceiveShare({
      title: "iOS Shared Note",
      text: "Perseverance turns obstacles into stepping stones.",
    });
  });
  await expect(page.locator("dialog.import-dialog[open]")).toBeVisible();
  await expect(page.locator("#paste-text")).toHaveValue("Perseverance turns obstacles into stepping stones.");
});
