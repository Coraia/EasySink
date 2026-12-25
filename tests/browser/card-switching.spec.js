import { test, expect } from "@playwright/test";
import { enableAll, pageIndex, read, readerDefaults } from "./reader-helpers.js";

const provider = `http://127.0.0.1:${process.env.WR_E2E_PROVIDER_PORT || "18768"}`;
const prose =
  "Serendipity and perspicacity accompanied the intrepid scholars across the archipelago " +
  "while quiet readers examine ordinary arguments. Paul writes (Rom. 5:12). John records (John 3:16).";

async function openDocument(page, request, title = "Card switching") {
  const response = await request.post("/api/documents", {
    data: { title, text: prose },
  });
  expect(response.ok()).toBe(true);
  const doc = await response.json();
  await read(page, doc.id);
  await expect(page.locator("#article [data-annotation]").nth(1)).toBeVisible();
  return doc;
}

function word(page, name) {
  return page.locator(`#article [data-word="${name}"]`).first();
}

function annotated(page, index = 0) {
  return page.locator("#article [data-annotation]").nth(index);
}

function card(page) {
  return page.locator(".annotation-pop");
}

async function uncoveredTarget(page, selector, { excluded = [], plainOnly = false, fromEnd = false } = {}) {
  const index = await page.locator(selector).evaluateAll((nodes, options) => {
    const candidates = options.fromEnd ? [...nodes].reverse() : nodes;
    const found = candidates.find(node => {
      const index = nodes.indexOf(node);
      if (options.excluded.includes(index)) return false;
      if (options.plainOnly && node.closest("[data-annotation]")) return false;
      const box = node.getBoundingClientRect();
      if (!box.width || !box.height) return false;
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return hit && (hit === node || node.contains(hit) || hit.closest(options.selector) === node);
    });
    return found ? nodes.indexOf(found) : -1;
  }, { excluded, plainOnly, fromEnd, selector });
  expect(index, `an uncovered touch target for ${selector}`).toBeGreaterThanOrEqual(0);
  return page.locator(selector).nth(index);
}

async function sameCard(page, handle) {
  expect(
    await handle.evaluate(el =>
      el.isConnected && el === document.querySelector(".annotation-pop")),
  ).toBe(true);
}

async function clickCitation(page, prefix) {
  await expect.poll(() => page.evaluate(() => CSS.highlights.get("bible-reference")?.size || 0))
    .toBeGreaterThan(0);
  const point = await page.evaluate(text => {
    const range = [...CSS.highlights.get("bible-reference")].find(item =>
      item.toString().startsWith(text));
    const box = range.getClientRects()[0];
    return { x: box.x + Math.min(4, box.width / 2), y: box.y + box.height / 2 };
  }, prefix);
  await page.mouse.click(point.x, point.y);
}

let savedProfile;

test.beforeEach(async ({ page, request }) => {
  savedProfile = await (await request.get("/api/profile")).json();
  await readerDefaults(page);
  await enableAll(request);
  await request.patch("/api/profile", {
    data: { density: 15, vocab_size: 500, l1_enabled: false },
  });
  page.__cardErrors = [];
  page.on("pageerror", error => page.__cardErrors.push(error.message));
});

test.afterEach(async ({ page, request }) => {
  expect(page.__cardErrors).toEqual([]);
  await request.patch("/api/profile", { data: savedProfile });
});

test("a delayed lookup shows a pending card on the next frame and fills the same element", async ({ page, request }) => {
  await page.route("**/api/lookup", async route => {
    await new Promise(resolve => setTimeout(resolve, 600));
    await route.continue();
  });
  await openDocument(page, request, "Immediate lookup feedback");
  await word(page, "quiet").click();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  await expect(card(page)).toHaveAttribute("data-card-state", "pending");
  await expect(card(page).getByRole("status")).toHaveText("正在查词…");
  const shell = await card(page).elementHandle();
  await expect(card(page)).toHaveAttribute("data-card-state", "ready", { timeout: 10000 });
  await expect(card(page).locator(".word-card-title h3")).toHaveText("quiet");
  await sameCard(page, shell);
});

test("annotated words and Bible citations switch cards; a plain word only closes", async ({ page, request }) => {
  await openDocument(page, request, "Complete card switching matrix");
  const initialPage = await pageIndex(page);
  await annotated(page, 0).click();
  await expect(card(page).locator(".word-card-title h3")).toBeVisible();
  const shell = await card(page).elementHandle();

  await annotated(page, 1).click();
  await expect(card(page)).toHaveAttribute("data-annotation-source", /./);
  await sameCard(page, shell);

  await word(page, "quiet").click();
  await expect(card(page)).toHaveCount(0);

  await annotated(page, 0).click();
  await expect(card(page)).toHaveAttribute("data-card-state", "ready");
  const reopened = await card(page).elementHandle();

  await clickCitation(page, "John 3:16");
  await expect(card(page).locator(".word-card-title h3")).toHaveText("约翰福音 3:16");
  await sameCard(page, reopened);

  await word(page, "quiet").click();
  await expect(card(page)).toHaveCount(0);

  await clickCitation(page, "Rom. 5:12");
  await expect(card(page).locator(".word-card-title h3")).toHaveText("罗马书 5:12");
  const citationShell = await card(page).elementHandle();
  await clickCitation(page, "John 3:16");
  await expect(card(page).locator(".word-card-title h3")).toHaveText("约翰福音 3:16");
  await sameCard(page, citationShell);

  await clickCitation(page, "John 3:16");
  await expect(card(page)).toHaveCount(0);
  await word(page, "quiet").click();
  await expect(card(page).locator(".word-card-title h3")).toHaveText("quiet");
  const leaf = await page.locator("#article .page-leaf").first().boundingBox();
  await page.mouse.click(leaf.x + leaf.width * 0.75, leaf.y + leaf.height * 0.85);
  await expect(card(page)).toHaveCount(0);
  expect(await pageIndex(page)).toBe(initialPage);
  await expect(page.locator(".reader")).toHaveAttribute("data-chrome", "closed");
});

test("touch dismissal leaves no background, sticky hover, article focus, page turn, or HUD", async ({ browser, request }) => {
  const context = await browser.newContext({
    baseURL: `http://127.0.0.1:${process.env.WR_E2E_PORT || "18767"}`,
    viewport: { width: 393, height: 852 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await readerDefaults(page);
    for (const id of ["collections", "notes", "tts"]) {
      await request.patch("/api/plugins/" + id, { data: { enabled: false } });
    }
    await openDocument(page, request, "Touch card cleanup");
    const target = annotated(page, 0);
    const before = await target.evaluate(el => getComputedStyle(el).backgroundColor);
    const initialPage = await pageIndex(page);
    await target.tap();
    await expect(card(page)).toBeVisible();
    const leaf = await page.locator("#article .page-leaf").first().boundingBox();
    await page.touchscreen.tap(leaf.x + leaf.width * 0.5, leaf.y + 24);
    await expect(card(page)).toHaveCount(0);
    const cleaned = await target.evaluate(el => ({
      background: getComputedStyle(el).backgroundColor,
      hover: el.matches(":hover"),
      focused: el === document.activeElement || el.contains(document.activeElement),
      articleFocus: document.querySelector("#article").contains(document.activeElement),
    }));
    expect(cleaned).toEqual({ background: before, hover: false, focused: false, articleFocus: false });

    await target.tap();
    await expect(card(page)).toBeVisible();
    await page.touchscreen.tap(leaf.x + leaf.width * 0.5, leaf.y + 24);
    await expect(card(page)).toHaveCount(0);
    expect(await pageIndex(page)).toBe(initialPage);
    await expect(page.locator(".reader")).toHaveAttribute("data-chrome", "closed");

    const lastAnnotationIndex = await page.locator("#article [data-annotation]").count() - 1;
    await annotated(page, lastAnnotationIndex).tap();
    await expect(card(page)).toBeVisible();
    const shell = await card(page).elementHandle();
    const nextAnnotation = await uncoveredTarget(page, "#article [data-annotation]", {
      excluded: [lastAnnotationIndex], fromEnd: true,
    });
    await nextAnnotation.tap();
    await expect(card(page)).toHaveAttribute("data-card-state", "ready");
    await sameCard(page, shell);
    const plain = await uncoveredTarget(page, "#article [data-word]", { plainOnly: true });
    const plainWord = await plain.getAttribute("data-word");
    await plain.tap();
    await expect(card(page)).toHaveCount(0);
    expect(plainWord).toBeTruthy();
    await annotated(page, lastAnnotationIndex).tap();
    await expect(card(page)).toBeVisible();
    const lastAnnotation = await uncoveredTarget(page, "#article [data-annotation]");
    await lastAnnotation.tap();
    await expect(card(page)).toHaveAttribute("data-card-state", "ready");
    await page.touchscreen.tap(leaf.x + leaf.width * 0.5, leaf.y + 24);
    await expect(card(page)).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test("lookup failure stays in the card and retry fills the same shell", async ({ page, request }) => {
  let failed = false;
  await page.route("**/api/lookup", async route => {
    if (!failed) {
      failed = true;
      await route.fulfill({ status: 503, json: { detail: "词典暂不可用" } });
      return;
    }
    await route.continue();
  });
  await openDocument(page, request, "Lookup retry");
  await word(page, "quiet").click();
  await expect(card(page).getByRole("alert")).toContainText("词典暂不可用");
  const shell = await card(page).elementHandle();
  await card(page).getByRole("button", { name: "重试", exact: true }).click();
  await expect(card(page).locator(".word-card-title h3")).toHaveText("quiet");
  await expect(card(page)).toHaveAttribute("data-card-state", "ready");
  await expect(card(page).getByRole("alert")).toHaveCount(0);
  await sameCard(page, shell);
});

test("a late previous lookup cannot overwrite the newer word card", async ({ page, request }) => {
  const releases = new Map();
  const seen = [];
  await page.route("**/api/lookup", async route => {
    const requested = route.request().postDataJSON().word;
    seen.push(requested);
    if (requested === "quiet" || requested === "ordinary") {
      await new Promise(resolve => releases.set(requested, resolve));
    }
    const response = await route.fetch();
    await route.fulfill({ response });
  });
  await openDocument(page, request, "Lookup response ordering");
  await word(page, "quiet").click();
  await expect.poll(() => seen.includes("quiet")).toBe(true);
  await word(page, "ordinary").click();
  await expect(card(page)).toHaveCount(0);
  expect(seen.includes("ordinary")).toBe(false);
  await word(page, "ordinary").click();
  await expect.poll(() => seen.includes("ordinary")).toBe(true);
  releases.get("ordinary")();
  await expect(card(page).locator(".word-card-title h3")).toHaveText("ordinary");
  const shell = await card(page).elementHandle();
  releases.get("quiet")();
  await page.waitForTimeout(700);
  await expect(card(page).locator(".word-card-title h3")).toHaveText("ordinary");
  await sameCard(page, shell);
});

test("an in-flight save blocks switching and a 503 remains as an in-card error", async ({ page, request }) => {
  let release, intercepted;
  const held = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { intercepted = resolve; });
  await page.route("**/api/collections/usage-feedback", async route => {
    intercepted();
    await held;
    await route.fulfill({ status: 503, json: { detail: "保存服务暂不可用" } });
  });
  await openDocument(page, request, "Save protection");
  const first = annotated(page, 0);
  const heading = await first.locator(".source-text").textContent();
  await first.click();
  const shell = await card(page).elementHandle();
  const need = card(page).locator('[data-usage-action="need"]');
  await expect(need).toBeEnabled();
  await need.click();
  await started;
  await annotated(page, 1).click();
  await expect(card(page).locator(".collections-status")).toContainText("正在保存，完成后才能关闭或切换卡片");
  await sameCard(page, shell);
  release();
  await expect(card(page).locator(".collections-status")).toContainText("保存失败：保存服务暂不可用");
  await expect(card(page).locator(".word-card-title h3")).toHaveText(heading.trim());
  await sameCard(page, shell);
});

test("an unsaved scope change asks before switching and can stay or switch", async ({ page, request }) => {
  await openDocument(page, request, "Unsaved scope protection");
  await annotated(page, 0).click();
  const shell = await card(page).elementHandle();
  await card(page).getByRole("button", { name: "调整生效范围" }).click();
  const select = card(page).getByLabel("生效范围", { exact: true });
  await expect(select.locator("option")).not.toHaveCount(0);
  const original = await select.inputValue();
  const alternative = await select.locator("option").evaluateAll((options, current) =>
    options.find(option => option.value !== current)?.value, original);
  await select.selectOption(alternative);

  let dialogSeen = page.waitForEvent("dialog");
  let clicking = annotated(page, 1).click();
  let dialog = await dialogSeen;
  expect(dialog.message()).toContain("生效范围尚未保存");
  await dialog.dismiss();
  await clicking;
  await sameCard(page, shell);
  await expect(select).toHaveValue(alternative);

  dialogSeen = page.waitForEvent("dialog");
  clicking = annotated(page, 1).click();
  dialog = await dialogSeen;
  await dialog.accept();
  await clicking;
  await sameCard(page, shell);
  await expect(card(page)).not.toContainText("生效范围尚未保存");
});

test("switching during AI context explanation never blocks or duplicates the paid request", async ({ page, request }) => {
  await request.put("/api/ai/config", { data: { text: {
    enabled: true, base_url: provider + "/v1", model: "slow-assist", api_key: "e2e-no-secret",
  } } });
  const calls = async () => (await (await request.get(provider + "/observed")).json()).chat.length;
  const before = await calls();
  const mutations = [];
  page.on("request", req => {
    if (req.method() === "POST" && req.url().endsWith("/context")) mutations.push("generate");
    if (req.method() === "DELETE" && req.url().includes("/assist-requests/")) mutations.push("cancel");
  });
  await openDocument(page, request, "AI switch lifecycle");
  await word(page, "quiet").click();
  await expect(card(page).locator("[data-context-generate]")).toBeEnabled();
  const shell = await card(page).elementHandle();
  await card(page).locator("[data-context-generate]").click();
  await expect.poll(calls).toBe(before + 1);

  await word(page, "ordinary").click();
  await expect(card(page)).toHaveCount(0);
  expect(await calls()).toBe(before + 1);

  await word(page, "quiet").click();
  await expect(card(page).locator(".context-result")).toContainText("令人信服", { timeout: 12000 });
  // One context request has a draft and a verification call in the provider fixture.
  expect(await calls()).toBe(before + 2);
  expect(mutations).toEqual(["generate"]);
});

test("phone card opened from selection closes on outside tap and restores handles", async ({ browser, request }) => {
  const context = await browser.newContext({
    viewport: { width: 393, height: 852 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await readerDefaults(page);
    await openDocument(page, request, "Selection card layering");
    const target = word(page, "quiet");
    const box = await target.boundingBox();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2, id: 1 }],
    });
    await page.waitForTimeout(380);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(page.locator("#reading-selection")).toBeVisible();
    await expect(page.locator(".selection-handle:not([hidden])")).toHaveCount(2);

    await page.locator('#reading-selection [data-selection-action="lookup"]').tap();
    await expect(card(page)).toBeVisible();
    await expect(page.locator(".selection-handle:not([hidden])")).toHaveCount(0);

    // First outside tap must close the topmost word card and restore the selection handles.
    await page.touchscreen.tap(24, 240);
    await expect(card(page)).toHaveCount(0);
    await expect(page.locator(".selection-handle:not([hidden])")).toHaveCount(2);

    // Second outside tap clears the selection without turning the page.
    const pageBefore = await pageIndex(page);
    await page.touchscreen.tap(24, 240);
    await expect(page.locator("#reading-selection")).toBeHidden();
    expect(await pageIndex(page)).toBe(pageBefore);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
