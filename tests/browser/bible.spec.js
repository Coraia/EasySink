import { expect, test } from "@playwright/test";
import { pageCount, pageIndex, readerDefaults } from "./reader-helpers.js";

const references = (page) =>
  page.evaluate(() => CSS.highlights.get("bible-reference")?.size || 0);

async function clickCitation(page, prefix) {
  await expect.poll(() => references(page)).toBeGreaterThan(0);
  const point = await page.evaluate((text) => {
    const range = [...CSS.highlights.get("bible-reference")].find((r) =>
      r.toString().startsWith(text),
    );
    const box = range.getClientRects()[0];
    return { x: box.x + Math.min(4, box.width / 2), y: box.y + box.height / 2 };
  }, prefix);
  await page.mouse.click(point.x, point.y);
}

test("Bible references show all verses without paging; version and opt-in behavior persist", async ({
  page,
  request,
}) => {
  await readerDefaults(page);
  const post = await request.post("/api/documents", {
    data: {
      title: "Reading Scripture references",
      text:
        "Original sin (Rom. 5:12–21). 见约翰福音 3:16。 Paul writes again (Rom. v. 18, 19).\n\n" +
        "A paragraph of ordinary text contains no scripture citation. ".repeat(
          170,
        ),
    },
  });
  await expect(post).toBeOK();
  const { id } = await post.json();
  await request.patch("/api/profile", { data: { density: 0 } });
  const read = async () => {
    await page.goto("/#/read/" + id);
    await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  };
  const toggle = async (enabled) => {
    await page.goto("/#/labs");
    await page.locator("[data-plugin=bible]").setChecked(enabled);
    await expect(page.locator("#plugin-save")).toContainText("已保存并生效");
  };

  await read();
  expect(await references(page)).toBe(0);
  await toggle(true);
  try {
    await read();
    expect(await pageCount(page)).toBeGreaterThan(1);
    const index = await pageIndex(page);
    const card = page.getByRole("dialog", { name: "圣经经文" });
    const heading = card.getByRole("heading");
    const select = card.getByLabel("译本");
    const body = card.getByRole("region", { name: "经文正文" });
    const notice = card.locator(".bible-notice");
    const scrollTop = () => body.evaluate((el) => el.scrollTop);
    await clickCitation(page, "Rom");
    await expect(heading).toHaveText("罗马书 5:12–21");
    await expect(body.locator("strong")).toHaveText(
      Array.from({ length: 10 }, (_, i) => String(i + 12)),
    );
    const pinned = [heading, select, notice];
    const before = await Promise.all(pinned.map((el) => el.boundingBox()));
    await body.hover();
    await page.mouse.wheel(1, 1000);
    await expect.poll(scrollTop).toBeGreaterThan(0);
    await expect
      .poll(() =>
        body.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
      )
      .toBeLessThanOrEqual(1);
    expect(await Promise.all(pinned.map((el) => el.boundingBox()))).toEqual(
      before,
    );
    await page.mouse.wheel(0, 1000);
    await page.mouse.wheel(1200, 0);
    await page.waitForTimeout(320);
    expect(await pageIndex(page)).toBe(index);
    await expect(card).toBeVisible();

    await select.selectOption("cnv");
    await expect(body).toHaveText("新译本正文需授权后提供。");
    await expect(notice).toContainText("环球圣经公会");
    await page.reload();
    await clickCitation(page, "Rom");
    await expect(select).toHaveValue("cnv");
    await expect(body).toHaveText("新译本正文需授权后提供。");
    await select.selectOption("cuvs");
    await expect(body.locator("strong")).toHaveCount(10);
    expect(await scrollTop()).toBe(0);
    await page.keyboard.press("Escape");
    const chinese = page.getByRole("button", {
      name: "查看经文 约翰福音 3:16",
    });
    await chinese.focus();
    await page.keyboard.press("Enter");
    await expect(heading).toHaveText("约翰福音 3:16");
    await expect(body).toContainText("神爱世人");
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
    await expect(chinese).toBeFocused();
    await page.locator("#show-tools").click();
    await page.locator("#tool-more").click();
    await expect(page.locator("#tool-bible")).toHaveCount(0);
  } finally {
    await toggle(false);
  }
  await read();
  expect(await references(page)).toBe(0);
  await expect(page.getByRole("button", { name: /^查看经文/ })).toHaveCount(0);
});
