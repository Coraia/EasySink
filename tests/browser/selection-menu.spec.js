import { test, expect } from "@playwright/test";
import { enableAll } from "./reader-helpers.js";

const provider = `http://127.0.0.1:${process.env.WR_E2E_PROVIDER_PORT || "18768"}`;
const PARAGRAPH =
  "The old river kept moving and everyone walked home before dark. Serendipity and perspicacity reward patient readers who look at every quiet page.";
const TEXT = Array.from({ length: 30 }, (_, i) => `${PARAGRAPH} Number ${i + 1} was long and calm.`).join("\n\n");
const WORD = ["查词", "笔记", "翻译", "语法", "朗读", "复制", "书签", "划线"];
const SENTENCE = ["划线", "笔记", "翻译", "语法", "朗读", "复制", "书签", "延展"];

let context, page, doc, errors, profile;

test.beforeEach(async ({ request }) => {
  await enableAll(request);
  await request.put("/api/ai/config", { data: { text: { enabled: false, clear_key: true } } });
  const { repeat, density, guides_v2_completed } = await (await request.get("/api/profile")).json();
  profile = { repeat, density, guides_v2_completed };
  await request.patch("/api/profile", { data: { repeat: true, density: 4, guides_v2_completed: true } });
  doc = await (await request.post("/api/documents", { data: { title: "Selection menu", text: TEXT } })).json();
});
test.afterEach(async ({ request }) => {
  await context.close();
  await request.put("/api/ai/config", { data: { text: { enabled: false, clear_key: true } } });
  await request.patch("/api/profile", { data: profile });
  expect(errors).toEqual([]);
});

async function open(browser, { width = 393, height = 852, phone = true, init } = {}) {
  context = await browser.newContext({ viewport: { width, height }, hasTouch: phone, isMobile: phone });
  page = await context.newPage();
  errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  if (init) await page.addInitScript(init);
  await page.goto(`/?readingPerf=1#/read/${doc.id}`);
  await ready();
  if (phone) await page.evaluate(() => { document.querySelector(".reader").dataset.pointer = "touch"; });
}
async function ready() {
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  await expect(page.locator(".reader")).toHaveAttribute("data-pagination-ready", "true");
}
const inReader = (fn, arg) =>
  page.evaluate(
    ([source, arg]) => (0, eval)(`(${source})`)(document.querySelector(".reader").__curlRendererTest.pages.r, arg),
    [fn.toString(), arg],
  );
const turnTo = async (index) => {
  await inReader((r, i) => r.pages.turn(i).then(() => {}), index);
  await expect(page.locator(".reader")).toHaveAttribute("data-page-index", String(index));
};
/** Select from one visible word to a later one; n counts matches, negative from the end. */
const choose = (from, to = from, n = 0) =>
  inReader((r, [from, to, n]) => {
    const words = [...document.querySelectorAll("#article [data-word]")].filter((el) => {
      const b = el.getBoundingClientRect();
      return b.width && b.left >= 0 && b.right <= innerWidth && b.top > 0 && b.bottom < innerHeight;
    });
    const starts = words.filter((el, i) => el.dataset.word === from && words.slice(i).some((x) => x.dataset.word === to));
    const start = starts.at(n), end = words.slice(words.indexOf(start)).find((x) => x.dataset.word === to);
    r.choose(r.anchorFor(start.dataset.sourceBlock, +start.dataset.sourceStart, +end.dataset.sourceEnd));
  }, [from, to, n]);
const menu = () => page.locator("#reading-selection");
const action = (id) => page.locator(`[data-selection-action="${id}"]`);
const toast = () => page.locator("#toast");
const labels = () => menu().locator(".selection-actions > button .reading-action-label").allTextContents();
const quote = () => inReader((r) => r.selection?.quote ?? null);

/** Where the menu sits against the selected lines and both handles. */
const placement = () =>
  inReader((r) => {
    const box = document.querySelector("#reading-selection").getBoundingClientRect();
    const hits = (b) => b.left < box.right && b.right > box.left && b.top < box.bottom && b.bottom > box.top;
    const lines = r.selectedTextRanges
      .flatMap(({ range }) => [...range.getClientRects()])
      .filter((b) => b.width && b.right > 0 && b.left < innerWidth && b.bottom > 0 && b.top < innerHeight);
    const handles = [...document.querySelectorAll(".selection-handle")].filter((el) => !el.hidden).map((el) => el.getBoundingClientRect());
    return {
      lines: lines.length,
      covered: lines.filter(hits).length,
      handles: handles.length,
      onHandles: handles.filter(hits).length,
      inside: box.left >= 14 && box.right <= innerWidth - 14 && box.top >= 12 && box.bottom <= innerHeight - 8,
    };
  });
const expectClear = async () => {
  await expect(menu()).toBeVisible();
  const at = await placement();
  expect(at.lines).toBeGreaterThan(0);
  expect(at).toMatchObject({ covered: 0, onHandles: 0, inside: true });
  return at;
};

for (const width of [360, 393, 412]) {
  test(`all eight actions fit at ${width}px without scrolling`, async ({ browser }) => {
    await open(browser, { width });
    await turnTo(1);
    for (const [from, to, names] of [["river", "river", WORD], ["The", "page", SENTENCE]]) {
      await choose(from, to);
      await expectClear();
      expect(await labels()).toEqual(names);
      const grid = await menu().locator(".selection-actions").evaluate((el) => {
        const edge = el.getBoundingClientRect();
        const boxes = [...el.children].map((b) => b.getBoundingClientRect());
        return {
          overflow: el.scrollWidth - el.clientWidth,
          rows: new Set(boxes.map((b) => b.top)).size,
          inside: boxes.every((b) => b.left >= edge.left - 0.5 && b.right <= edge.right + 0.5),
          smallest: Math.min(...boxes.map((b) => Math.min(b.width, b.height))),
        };
      });
      expect(grid).toMatchObject({ rows: 2, inside: true });
      expect(grid.overflow).toBeLessThanOrEqual(0);
      expect(grid.smallest).toBeGreaterThanOrEqual(44);
    }
  });
}

test("the menu stays off the selection and its handles wherever it is on the page", async ({ browser }) => {
  await open(browser);
  await turnTo(1);
  for (const [from, to, n] of [["quiet", "calm", 0], ["The", "page", 0], ["moving", "home", -1], ["Serendipity", "Serendipity", -1]]) {
    await choose(from, to, n);
    await expectClear();
  }

  // Across a page turn: clear on the page where it starts and where it ends.
  const across = await inReader((r) => {
    const words = [...document.querySelectorAll("#article [data-word]")].filter((el) => {
      const b = el.getBoundingClientRect();
      return b.width && b.left >= 0 && b.right <= innerWidth && b.top > 0 && b.bottom < innerHeight;
    });
    const from = words.at(-6), at = r.doc.blocks.findIndex((b) => b.id === from.dataset.sourceBlock);
    const first = r.doc.blocks[at], next = r.doc.blocks[at + 1];
    const parts = [r.anchorFor(first.id, +from.dataset.sourceStart, first.text.length), r.anchorFor(next.id, 0, next.text.length)];
    r.choose({ ...parts[0], quote: parts.map((p) => p.quote).join("\n\n"), segments: parts });
    return r.pages.index;
  });
  await expectClear();
  await inReader((r, i) => r.pages.turn(i, false, "selection-extend", { keepSelection: true }).then(() => {}), across + 1);
  await expect(page.locator(".reader")).toHaveAttribute("data-page-index", String(across + 1));
  await expectClear();

  // A full page leaves no free side; the handles must still be reachable.
  await turnTo(1);
  await inReader((r) => {
    const words = [...document.querySelectorAll("#article [data-word]")].filter((el) => {
      const b = el.getBoundingClientRect();
      return b.width && b.left >= 0 && b.right <= innerWidth && b.top > 0 && b.bottom < innerHeight;
    });
    const from = words[0], to = words.at(-1);
    const ids = r.doc.blocks.map((b) => b.id), blocks = r.doc.blocks.slice(ids.indexOf(from.dataset.sourceBlock), ids.indexOf(to.dataset.sourceBlock) + 1);
    const parts = blocks.map((b) => r.anchorFor(b.id, b.id === from.dataset.sourceBlock ? +from.dataset.sourceStart : 0, b.id === to.dataset.sourceBlock ? +to.dataset.sourceEnd : b.text.length));
    r.choose({ ...parts[0], quote: parts.map((p) => p.quote).join("\n\n"), segments: parts });
  });
  await expect(menu()).toBeVisible();
  expect(await placement()).toMatchObject({ handles: 2, onHandles: 0, inside: true });

  await page.setViewportSize({ width: 852, height: 393 });
  await ready();
  await choose("The", "dark");
  await expectClear();
  expect(await labels()).toEqual(WORD);
});

test("changing state never moves the eight actions", async ({ browser }) => {
  await open(browser);
  await turnTo(1);
  await choose("The", "page");
  await action("collections-highlight").tap();
  await expect(action("collections-highlight")).toHaveAttribute("aria-pressed", "true");
  await expect(action("bookmarks")).toHaveAttribute("aria-pressed", "false");
  await action("bookmarks").tap();
  await expect(action("bookmarks")).toHaveAttribute("aria-pressed", "true");
  expect(await labels()).toEqual(SENTENCE);

  let answer;
  await page.route("**/translate-selection", async (route) => {
    await new Promise((resolve) => { answer = resolve; });
    await route.fulfill({ status: 502, contentType: "application/json", body: '{"detail":"译文没有生成"}' });
  });
  await action("translation").tap();
  await expect.poll(labels).toEqual(SENTENCE.with(2, "取消"));
  answer();
  await expect(menu().locator(".selection-extra button")).toHaveText(["重新生成译文"]);
  expect(await labels()).toEqual(SENTENCE);
  await expectClear();

  await inReader((r) => r.selectionAction("pdf-source", "核对原版", () => {}));
  await expect(menu().locator(".selection-extra button")).toHaveText(["重新生成译文", "原版"]);
  expect(await labels()).toEqual(SENTENCE);
  await expectClear();

  await turnTo(await inReader((r) => r.pages.total - 1));
  await inReader((r) => r.choose(r.anchorFor(r.doc.blocks.at(-1).id, 0, r.doc.blocks.at(-1).text.length)));
  expect(await labels()).toEqual(SENTENCE);
  await expect(action("extend-next")).toBeDisabled();
});

test("an unconfigured AI is quiet but readable in every theme", async ({ browser }) => {
  await open(browser);
  await turnTo(1);
  for (const theme of ["paper", "sepia", "night"]) {
    await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
    await choose("The", "page");
    for (const id of ["translation", "grammar"]) {
      const { quiet, normal } = await action(id).evaluate((el) => {
        const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
        const light = (color) => {
          canvas.fillStyle = color;
          canvas.fillRect(0, 0, 1, 1);
          const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const paper = light(getComputedStyle(el.closest("#reading-selection")).backgroundColor);
        const contrast = (color) => {
          const [low, high] = [light(color), paper].sort((a, b) => a - b);
          return (high + 0.05) / (low + 0.05);
        };
        return {
          quiet: contrast(getComputedStyle(el).color),
          normal: contrast(getComputedStyle(document.querySelector('[data-selection-action="copy"]')).color),
        };
      });
      expect(quiet, `${theme} ${id}`).toBeGreaterThanOrEqual(4.5);
      expect(quiet, `${theme} ${id}`).toBeLessThan(normal * 0.7);
    }
  }
});

for (const way of ["the return link", "the system back key"]) {
  test(`setting up AI comes back to the same page and selection by ${way}`, async ({ browser }) => {
    await open(browser, way === "the system back key" ? { init: () => { window.easySinkHost = { platform: "android" }; } } : {});
    await turnTo(3);
    await choose("The", "page");
    const before = await quote();
    const sent = [];
    page.on("request", (r) => r.url().includes("translate-selection") && sent.push(r.url()));
    await page.evaluate(() => localStorage.setItem("wr2:toast-enabled", "false"));
    await action("translation").tap();
    await expect(toast()).toContainText("使用「翻译」需要先配置文本 AI");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    expect(sent).toHaveLength(1);
    await toast().getByRole("button", { name: "去配置 →" }).tap();

    await expect(page).toHaveURL(/#\/ai$/);
    await page.locator("#ai-text-url").fill(provider + "/v1");
    await page.locator("#ai-text-model").fill("e2e-model");
    await page.locator("#ai-text-key").fill("e2e-no-secret");
    await page.locator("#ai-text-test").tap();
    await expect(page.locator("#ai-text-status")).toContainText("连接成功");
    if (way === "the return link") await page.locator("#ai-return-reading").tap();
    else expect(await page.evaluate(() => window.__easySinkHandleBack())).toBe(true);

    await ready();
    await expect(page.locator(".reader")).toHaveAttribute("data-page-index", "3");
    await expect.poll(quote).toBe(before);
    await expect(menu()).toBeVisible();
    await expect(action("translation")).not.toHaveAttribute("data-needs-ai");
    await expect(page.locator(".reader a.back, .reader [aria-label='返回书架']").first()).not.toHaveAttribute("href", "#/ai");
    expect(sent).toHaveLength(1);

    await action("translation").tap();
    await expect(page.locator("#translation-pane")).toBeVisible();
    expect(sent).toHaveLength(2);
  });
}

test("going elsewhere from the AI page gives up the way back", async ({ browser }) => {
  await open(browser);
  await turnTo(2);
  await choose("The", "page");
  await action("grammar").tap();
  await toast().getByRole("button", { name: "去配置 →" }).tap();
  await expect(page.locator("#ai-return-reading")).toBeVisible();
  await page.goto("/#/notes");
  await expect(page.locator("#app .loading")).toHaveCount(0);
  await page.goto("/#/ai");
  await expect(page.locator("#ai-text-form")).toBeVisible();
  await expect(page.locator("#ai-return-reading")).toHaveCount(0);
});

test("a saved translation still opens without AI", async ({ browser, request }) => {
  await request.put("/api/ai/config", {
    data: { text: { enabled: true, base_url: provider + "/v1", model: "e2e-model", api_key: "e2e-no-secret" } },
  });
  await open(browser);
  await turnTo(1);
  await choose("The", "page");
  await action("translation").tap();
  await expect(page.locator("#translation-pane")).toBeVisible();
  await request.put("/api/ai/config", { data: { text: { enabled: false } } });
  await page.reload();
  await ready();
  await turnTo(1);
  await choose("The", "page");
  await expect(action("translation")).toHaveAttribute("data-needs-ai", "");
  await action("translation").tap();
  await expect(page.locator("#translation-pane")).toBeVisible();
  await expect(toast()).not.toContainText("需要先配置");
});

test("the desktop menu stays one row, keeps 收起, and shares the AI guide", async ({ browser }) => {
  await open(browser, { width: 1280, height: 800, phone: false });
  await choose("The", "page");
  expect(await labels()).toEqual(["复制", "划线", "笔记", "翻译", "朗读", "语法", "延展", "书签", "收起"]);
  const tops = await menu().locator("button").evaluateAll((all) => all.map((b) => b.getBoundingClientRect().top));
  expect(new Set(tops).size).toBe(1);
  await action("grammar").click();
  await expect(toast()).toContainText("使用「语法」需要先配置文本 AI");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await page.locator("[data-selection-clear]").click();
  await expect(menu()).toBeHidden();
});
