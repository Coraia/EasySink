import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { readerDefaults, tools } from "./reader-helpers.js";

const provider = `http://127.0.0.1:${process.env.WR_E2E_PROVIDER_PORT || "18768"}`;
const shots = process.env.WR_TIMELINE_SHOTS;
const observed = async (request) =>
  (await (await request.get(provider + "/observed")).json()).chat.filter(
    (item) => item.task === "reading-timeline",
  );

test.beforeEach(async ({ page, request }) => {
  await readerDefaults(page);
  for (const plugin of ["timeline", "library", "importer"])
    await expect(
      await request.patch("/api/plugins/" + plugin, {
        data: { enabled: true },
      }),
    ).toBeOK();
  await expect(
    await request.put("/api/ai/config", {
      data: {
        text: {
          enabled: true,
          model: "e2e-model",
          base_url: provider + "/v1",
          api_key: "e2e-no-secret",
        },
      },
    }),
  ).toBeOK();
});

async function upload(request, fixture) {
  const response = await request.post("/api/import", {
    multipart: {
      file: {
        name: fixture + ".epub",
        mimeType: "application/epub+zip",
        buffer: execFileSync(".venv/bin/python", [
          "tests/browser/epub_fixtures.py",
          fixture,
        ]),
      },
    },
  });
  await expect(response).toBeOK();
  return (await response.json()).chapters;
}

async function open(page, id) {
  await page.goto("/#/read/" + id);
  await tools(page, "timeline");
  await expect(page.locator(".tl-workspace")).toBeVisible();
}

async function generate(page) {
  await page.getByRole("button", { name: "整理到当前位置" }).click();
  await expect(
    page.getByText("将发送以下章节", { exact: false }),
  ).toBeVisible();
  await page.getByRole("button", { name: "确认发送" }).click();
}

async function screenshot(page, name) {
  if (shots)
    await page.screenshot({
      path: join(shots, name + ".png"),
      animations: "disabled",
    });
}

test("EPUB timeline requires consent, jumps across chapters, and respects rewind", async ({
  page,
  request,
}) => {
  const chapters = await upload(request, "timeline-novel");
  const before = (await observed(request)).length;
  await open(page, chapters[2].doc_id);
  await expect(
    page.getByText("这个范围还没有已验证的年表事件。"),
  ).toBeVisible();
  expect((await observed(request)).length).toBe(before);
  await page.getByRole("button", { name: "整理到当前位置" }).click();
  await expect(page.getByText("Chapter I、Chapter III")).toBeVisible();
  expect((await observed(request)).length).toBe(before);
  await page.getByRole("button", { name: "确认发送" }).click();
  await expect(page.locator(".tl-event")).toHaveCount(2);
  const requests = (await observed(request)).slice(before);
  expect(requests.length).toBe(2);
  expect(JSON.stringify(requests)).not.toContain("very much she admired");
  await screenshot(page, "novel-timeline");
  const zoom = page.locator(".tl-zoom output");
  const fit = page.getByRole("button", { name: "适应画面" });
  await page.locator(".tl-scroll").hover();
  await page.mouse.wheel(0, -120);
  await expect(zoom).toHaveText("100%");
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -120);
  await page.keyboard.up("Control");
  await expect(zoom).toHaveText("118%");
  await fit.click();
  await page.getByRole("button", { name: "人物关系", exact: true }).click();
  await expect(page.locator(".tl-node")).toHaveCount(4);
  await expect(page.locator(".tl-link")).toHaveCount(1);
  await screenshot(page, "novel-graph");
  const node = page.locator(".tl-node").first();
  const start = await node.boundingBox();
  await page.locator(".tl-canvas").hover();
  await page.mouse.wheel(120, 0);
  await expect
    .poll(async () => Math.round((await node.boundingBox()).x - start.x))
    .toBe(-120);
  await expect(zoom).toHaveText("100%");
  await page.mouse.wheel(0, -120);
  await expect(zoom).toHaveText("113%");
  await page.getByRole("button", { name: "年表", exact: true }).click();
  await page
    .locator(".tl-event")
    .getByRole("button", { name: "内瑟菲尔德庄园租出" })
    .click();
  await page.getByRole("button", { name: "跳到原文" }).click();
  await expect(page).toHaveURL(new RegExp("/read/" + chapters[0].doc_id + "$"));
  await expect(page.locator("#article .anchor-flash")).toContainText(
    "Netherfield Park is let at last",
  );
  const back = page.getByRole("button", { name: "回到刚才" });
  await expect(back).toBeVisible();
  await screenshot(page, "novel-source-jump");
  await back.click();
  await expect(page).toHaveURL(new RegExp("/read/" + chapters[2].doc_id + "$"));
  await open(page, chapters[1].doc_id);
  await expect(page.locator(".tl-event")).toHaveCount(1);
  await expect(page.locator(".tl-board")).not.toContainText("人物共舞");
});

test("CUV EPUB preserves relative ages, merges cross-book evidence, and supports family and alias review", async ({
  page,
  request,
}) => {
  const chapters = await upload(request, "timeline-bible");
  await open(page, chapters.at(-1).doc_id);
  const spoiler = page.getByRole("checkbox", { name: /防剧透/ });
  await expect(spoiler).toBeVisible();
  await expect(spoiler).not.toBeChecked();
  await generate(page);
  await expect(page.locator(".tl-event").first()).toBeVisible({
    timeout: 20000,
  });
  await page.locator("[data-field=book]").selectOption("Luke");
  const lukeEvent = page.locator(".tl-event");
  await expect(lukeEvent).toHaveCount(1);
  const sourceCell = await page.locator("[data-row] > div").first().boundingBox();
  expect((await lukeEvent.boundingBox()).x).toBeGreaterThan(sourceCell.x);
  await page.locator("[data-field=book]").selectOption("Gen");
  await expect(page.locator(".tl-index")).toContainText("七十五岁");
  await page
    .locator(".tl-event")
    .getByRole("button", { name: "所多玛被毁" })
    .click();
  await expect(page.locator(".tl-pills")).toContainText("19:24");
  await expect(page.locator(".tl-pills")).toContainText("17:29");
  await screenshot(page, "bible-timeline");
  await page.getByRole("button", { name: "家谱", exact: true }).click();
  await expect(page.locator(".tl-link").first()).toBeVisible();
  const abraham = page.locator(".tl-node[aria-label='亚伯拉罕']");
  await abraham.press("Enter");
  await expect(page.getByText("亚伯兰 → 亚伯拉罕")).toBeVisible();
  await screenshot(page, "bible-family");
  const circle = abraham.locator("circle").last();
  const start = await circle.boundingBox();
  const transform = await abraham.getAttribute("transform");
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    start.x + start.width / 2 + 28,
    start.y + start.height / 2 + 26,
    { steps: 4 },
  );
  await page.mouse.up();
  await expect(abraham).not.toHaveAttribute("transform", transform);
  await page.getByRole("button", { name: "手动纠正：解除合并" }).click();
  await expect(page.locator(".tl-node[aria-label='亚伯兰']")).toBeVisible();
  await page.getByRole("button", { name: "恢复经文匹配" }).click();
  await expect(page.locator(".tl-node[aria-label='亚伯兰']")).toHaveCount(0);
});
