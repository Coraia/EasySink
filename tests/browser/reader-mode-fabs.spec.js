import { test, expect } from "@playwright/test";
import { enableAll, pageIndex } from "./reader-helpers.js";

const provider = `http://127.0.0.1:${process.env.WR_E2E_PROVIDER_PORT || "18768"}`;
const TEXT = Array.from(
  { length: 16 },
  (_, i) => `Paragraph ${i + 1}: The quiet reader followed the river and kept the argument in order.`,
).join("\n\n");

async function openPhone(browser, request) {
  await enableAll(request);
  await request.patch("/api/profile", { data: { guides_v2_completed: true, onboarding_completed: true } });
  const doc = await (await request.post("/api/documents", { data: { title: "Mode fabs", text: TEXT } })).json();
  const context = await browser.newContext({
    viewport: { width: 393, height: 852 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`/#/read/${doc.id}`);
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  await expect(page.locator(".reader")).toHaveAttribute("data-pagination-ready", "true");
  return { context, page, errors, doc };
}

async function openHud(page) {
  await page.locator("#show-tools").tap();
  await expect(page.locator(".reader")).toHaveAttribute("data-chrome", "open");
}

test("phone mode pills appear with the HUD and hide when it closes", async ({ browser, request }) => {
  const { context, page, errors } = await openPhone(browser, request);
  await request.put("/api/ai/config", { data: { text: {
    enabled: true, base_url: provider + "/v1", model: "e2e-model", api_key: "e2e-no-secret",
  } } });
  await page.reload();
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  try {
    const fabs = page.locator("#reader-mode-fabs");
    await expect(page.locator(".reader")).toHaveAttribute("data-chrome", "closed");
    await expect(fabs).toBeHidden();
    await openHud(page);
    await expect(fabs).toBeVisible();
    await expect(fabs).not.toHaveAttribute("data-ai-locked", "");
    const translation = page.locator("[data-page-translation-toggle]");
    const grammar = page.locator("[data-grammar-mode-toggle]");
    await expect(translation).toHaveText("译文");
    await expect(grammar).toHaveText("语法");
    const before = await pageIndex(page);
    await translation.tap();
    await expect(translation).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".reader")).toHaveAttribute("data-chrome", "open");
    expect(await pageIndex(page)).toBe(before);
    await grammar.tap();
    await expect(grammar).toHaveAttribute("aria-pressed", "true");
    await page.locator("#chrome-dismiss").tap();
    await expect(page.locator(".reader")).toHaveAttribute("data-chrome", "closed");
    await expect(fabs).toBeHidden();
    expect(await pageIndex(page)).toBe(before);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await request.put("/api/ai/config", { data: { text: { enabled: false, clear_key: true } } });
  }
});

test("unconfigured phone pills guide to AI setup and do not start a paid request", async ({ browser, request }) => {
  await request.put("/api/ai/config", { data: { text: { enabled: false, clear_key: true } } });
  const { context, page, errors } = await openPhone(browser, request);
  const sent = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && /page-translation|grammar\/batch/.test(req.url())) sent.push(req.url());
  });
  try {
    const fabs = page.locator("#reader-mode-fabs");
    await expect(fabs).toBeHidden();
    await openHud(page);
    await expect(fabs).toHaveAttribute("data-ai-locked", "");
    await page.locator("[data-page-translation-toggle]").tap();
    await expect(page.locator("#toast")).toContainText("使用「整本翻译」需要先配置文本 AI");
    const toastBox = await page.locator("#toast").boundingBox();
    const fabBox = await page.locator("#reader-mode-fabs").boundingBox();
    expect(toastBox.y).toBeGreaterThan(page.viewportSize().height / 2);
    expect(toastBox.y + toastBox.height).toBeLessThanOrEqual(fabBox.y + 1);
    await expect(page.locator("[data-page-translation-toggle]")).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator("[data-page-translation]")).toBeHidden();
    await page.locator("[data-grammar-mode-toggle]").tap();
    await expect(page.locator("#toast")).toContainText("使用「语法模式」需要先配置文本 AI");
    await expect(page.locator("[data-grammar-mode-toggle]")).toHaveAttribute("aria-pressed", "false");
    expect(sent.filter((url) => url.includes("grammar/batch"))).toEqual([]);
    await page.locator("#toast").getByRole("button", { name: "去配置 →" }).tap();
    await expect(page).toHaveURL(/#\/ai$/);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
