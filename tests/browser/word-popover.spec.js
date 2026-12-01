import { test, expect } from "@playwright/test";
import fs from "node:fs";
import { readerDefaults, pageIndex, goPage } from "./reader-helpers.js";
const sample =
  "A prominent contribution can change our understanding.\n\n" +
  fs.readFileSync("web/sample.txt", "utf8");
async function openWord(page, request) {
  const doc = await (
    await request.post("/api/documents", {
      data: { title: "Word card scroll check", text: sample },
    })
  ).json();
  await page.goto("/#/read/" + doc.id);
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  await page.locator('.source-unit[data-word="prominent"]').first().click();
  await expect(page.locator(".annotation-pop [data-context-generate]")).toBeVisible();
  return page.getByRole("dialog", { name: "注释详情" });
}
async function wheelOver(page, pop, delta) {
  const rect = await pop.boundingBox(),
    view = page.viewportSize();
  await page.mouse.move(
    rect.x + rect.width / 2,
    Math.min(view.height - 25, rect.y + 60),
  );
  await page.mouse.wheel(0, delta);
  await page.waitForTimeout(250);
}
async function fits(page, pop) {
  await expect
    .poll(async () => {
      const rect = await pop.boundingBox(),
        view = page.viewportSize();
      return (
        !!rect &&
        rect.y >= 13 &&
        rect.x >= 13 &&
        rect.y + rect.height <= view.height - 13 &&
        rect.x + rect.width <= view.width - 13
      );
    })
    .toBe(true);
}
test.beforeEach(async ({ page, request }) => {
  await readerDefaults(page);
  page.__errors = [];
  page.on("pageerror", (e) => page.__errors.push(e.message));
  for (const id of ["tts", "progress", "notes", "translate", "grammar"])
    await request.patch("/api/plugins/" + id, { data: { enabled: true } });
  await request.patch("/api/profile", {
    data: { density: 0, vocab_size: 8000 },
  });
  await request.put("/api/ai/config", {
    data: {
      text: { enabled: false },
      speech: { enabled: false, mode: "browser" },
    },
  });
});
test.afterEach(async ({ page }) => expect(page.__errors).toEqual([]));
for (const [model, outcome] of [["slow-assist", "result"], ["slow-assist-rate-limit", "error"]]) {
  test(`a reopened word card shows the pending explanation's ${outcome} without another request`, async ({ page, request }) => {
    const provider = `http://127.0.0.1:${process.env.WR_E2E_PROVIDER_PORT || "18768"}`;
    await request.put("/api/ai/config", { data: { text: {
      enabled: true, base_url: provider + "/v1", model, api_key: "e2e-no-secret",
    } } });
    const calls = async () => (await (await request.get(provider + "/observed")).json()).chat.length;
    const before = await calls(), mutations = [];
    page.on("request", req => {
      if (req.method() === "POST" && req.url().endsWith("/context")) mutations.push("generate");
      if (req.method() === "DELETE" && req.url().includes("/assist-requests/")) mutations.push("cancel");
    });
    const pop = await openWord(page, request);
    const word = page.locator('.source-unit[data-word="prominent"]').first();
    const result = pop.locator(".context-result");
    const status = pop.locator("[data-context-status]");
    const close = pop.getByRole("button", { name: "关闭注释" });
    await expect(result).toBeEmpty();
    await pop.locator("[data-context-generate]").click();
    await expect.poll(calls).toBe(before + 1);
    await close.click();
    await expect(pop).toHaveCount(0);
    await word.click();
    await expect(status).toContainText("正在解释");

    const expectOutcome = async () => {
      if (outcome === "result") {
        await expect(result).toContainText("令人信服");
        await expect(status).not.toContainText("正在解释");
      } else {
        await expect(status).toHaveText("解释服务额度不足或繁忙，不会自动重试。");
        await expect(result).toBeEmpty();
        await expect(pop.getByRole("button", { name: "重新解释", exact: true })).toBeEnabled();
      }
    };
    await expectOutcome();
    await close.click();
    await word.click();
    await expectOutcome();
    expect(await calls()).toBe(before + 2);
    expect(mutations).toEqual(["generate"]);
  });
}

for (const kind of ["unknown", "connection"]) {
  test(`word explanation ${kind} failure has honest recovery copy`, async ({ page, request }) => {
    const message = "服务结果未知；可明确重新解释，可能再次计费。";
    let failed = false;
    await page.route("**/context/preview", async route => {
      const response = await route.fetch();
      const plan = await response.json();
      if (failed && kind === "unknown") plan.attempt = { state: "unknown", error: message, http_status: 409 };
      await route.fulfill({ response, json: plan });
    });
    await page.route("**/context", async route => {
      failed = true;
      if (kind === "connection") await route.abort("failed");
      else await route.fulfill({ status: 409, json: { detail: { code: "context_unknown", message } } });
    });
    const pop = await openWord(page, request);
    await pop.locator("[data-context-generate]").click();
    await expect(pop.locator("[data-context-status]")).toHaveText(kind === "unknown" ? message :
      "连接中断，尚未取得解释结果。请重新查看已保存结果，不会自动重新解释。");
    await expect(pop.locator("[data-context-status]")).not.toContainText("正在解释");
    if (kind === "unknown") {
      await expect(pop.getByRole("button", { name: "重新解释", exact: true })).toBeEnabled();
      await page.keyboard.press("Escape");
      await page.locator('.source-unit[data-word="prominent"]').first().click();
      await expect(pop.locator("[data-context-status]")).toHaveText(message);
      await expect(pop.getByRole("button", { name: "重新解释", exact: true })).toBeEnabled();
    }
  });
}

test("word explanation keeps the 502 reason immediately and on reopening", async ({ page, request }) => {
  const message = "模型改动或遗漏了原文对应";
  let failed = false;
  await page.route("**/context/preview", async route => {
    const response = await route.fetch();
    const plan = await response.json();
    if (failed) plan.attempt = { state: "failed", error: message, http_status: 502 };
    await route.fulfill({ response, json: plan });
  });
  await page.route("**/context", async route => {
    failed = true;
    await route.fulfill({ status: 502, json: { detail: message } });
  });
  const pop = await openWord(page, request);
  await pop.locator("[data-context-generate]").click();
  await expect(pop.locator("[data-context-status]")).toHaveText(message);
  await page.keyboard.press("Escape");
  await page.locator('.source-unit[data-word="prominent"]').first().click();
  await expect(pop.locator("[data-context-status]")).toHaveText(message);
});

test("short word card consumes trackpad wheel without moving the background; closing restores pagination", async ({
  page,
  request,
}, info) => {
  await page.setViewportSize({ width: 1379, height: 720 });
  const pop = await openWord(page, request);
  const bg = await page.evaluate(() => scrollY);
  const index = await pageIndex(page);
  await wheelOver(page, pop, 420);
  expect(await page.evaluate(() => scrollY)).toBe(bg);
  expect(await pageIndex(page)).toBe(index);
  await fits(page, pop);
  await info.attach("short-word-card.png", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  await page.keyboard.press("Escape");
  await expect(pop).toHaveCount(0);
  await goPage(page, index + 1);
});
test("long asynchronous word explanation stays inside the viewport and scrolls independently at both boundaries", async ({
  page,
  request,
}, info) => {
  await page.setViewportSize({ width: 1379, height: 720 });
  await request.put("/api/ai/config", {
    data: {
      text: {
        enabled: true,
        base_url: `http://127.0.0.1:${process.env.WR_E2E_PROVIDER_PORT || "18768"}/v1`,
        model: "long-context",
        api_key: "e2e-no-secret",
      },
    },
  });
  const pop = await openWord(page, request);
  await pop.locator("[data-context-generate]").click();
  await expect(pop.locator(".context-result")).toContainText(
    "这是本机验收用的长解释",
  );
  await fits(page, pop);
  expect(
    await pop.evaluate((el) => el.scrollHeight - el.clientHeight),
  ).toBeGreaterThan(100);
  const bg = await page.evaluate(() => scrollY);
  await wheelOver(page, pop, 340);
  expect(await pop.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect(await page.evaluate(() => scrollY)).toBe(bg);
  await pop.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await wheelOver(page, pop, 700);
  expect(await page.evaluate(() => scrollY)).toBe(bg);
  const bottom = await pop.evaluate((el) => el.scrollTop);
  await wheelOver(page, pop, -180);
  expect(await pop.evaluate((el) => el.scrollTop)).toBeLessThan(bottom);
  await pop.evaluate((el) => (el.scrollTop = 0));
  await wheelOver(page, pop, -700);
  expect(await page.evaluate(() => scrollY)).toBe(bg);
  await info.attach("long-card-scroll.png", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  await page.setViewportSize({ width: 390, height: 640 });
  await fits(page, pop);
  const mobileBg = await page.evaluate(() => scrollY);
  await wheelOver(page, pop, 450);
  expect(await page.evaluate(() => scrollY)).toBe(mobileBg);
  await info.attach("word-card-resized.png", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  await page.keyboard.press("Escape");
  await expect(pop).toHaveCount(0);
});
