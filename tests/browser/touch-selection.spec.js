import { test, expect } from "@playwright/test";
import { enableAll } from "./reader-helpers.js";

const PARAGRAPH =
  "The old river kept moving and everyone walked home before dark. Serendipity and perspicacity reward patient readers who look at every quiet page.";
const TEXT = Array.from({ length: 30 }, (_, i) => `${PARAGRAPH} Number ${i + 1} was long and calm.`).join("\n\n");

let context, page, touch, errors, profile;

test.beforeEach(async ({ browser, request }) => {
  await enableAll(request);
  const { repeat, density, guides_v2_completed } = await (await request.get("/api/profile")).json();
  profile = { repeat, density, guides_v2_completed };
  await expect(await request.patch("/api/profile", { data: { repeat: true, density: 4, guides_v2_completed: true } })).toBeOK();
  const doc = await (await request.post("/api/documents", { data: { title: "Touch selection", text: TEXT } })).json();
  context = await browser.newContext({ viewport: { width: 393, height: 852 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true });
  page = await context.newPage();
  errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const cdp = await context.newCDPSession(page);
  touch = (type, x, y) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: x === undefined ? [] : [{ x, y, id: 1 }] });
  await page.goto(`/?readingPerf=1#/read/${doc.id}`);
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  await expect(page.locator(".reader")).toHaveAttribute("data-pagination-ready", "true");
  await turnTo(1);
});
test.afterEach(async ({ request }) => {
  await context.close();
  await expect(await request.patch("/api/profile", { data: profile })).toBeOK();
  expect(errors).toEqual([]);
});

const inReader = (fn, arg) =>
  page.evaluate(
    ([source, arg]) => (0, eval)(`(${source})`)(document.querySelector(".reader").__curlRendererTest.pages.r, arg),
    [fn.toString(), arg],
  );
async function turnTo(index) {
  await inReader((r, i) => r.pages.turn(i).then(() => {}), index);
  await expect(page.locator(".reader")).toHaveAttribute("data-page-index", String(index));
}
const quote = () => inReader((r) => r.selection?.quote ?? null);
const handles = () => page.locator(".selection-handle:visible");
const menu = () => page.locator("#reading-selection");
const card = () => page.locator(".annotation-pop");
const action = (id) => page.locator(`[data-selection-action="${id}"]`);

/** Centre (or an edge) of the nth visible occurrence of a word. */
const word = (text, { n = 0, edge = 0.5 } = {}) =>
  page.evaluate(
    ([text, n, edge]) => {
      const box = [...document.querySelectorAll("#article [data-word]")]
        .filter((el) => el.dataset.word === text)
        .map((el) => el.getBoundingClientRect())
        .filter((b) => b.width && b.left >= 0 && b.right <= innerWidth && b.top > 70 && b.bottom < innerHeight - 60)[n];
      return [box.left + box.width * edge, box.top + box.height / 2];
    },
    [text, n, edge],
  );
async function glide(from, to, steps = 8) {
  for (let i = 1; i <= steps; i++) {
    await touch("touchMove", from[0] + ((to[0] - from[0]) * i) / steps, from[1] + ((to[1] - from[1]) * i) / steps);
    await page.waitForTimeout(16);
  }
}
async function press(at, ms = 420) {
  await touch("touchStart", ...at);
  await page.waitForTimeout(ms);
}
async function pressAndDrag(from, to, ms) {
  await press(from, ms);
  await glide(from, to);
  await touch("touchEnd");
}
async function tap(at) {
  await touch("touchStart", ...at);
  await page.waitForTimeout(40);
  await touch("touchEnd");
}
const expectQuiet = async (index = 1) => {
  await page.waitForTimeout(500);
  await expect(page.locator(".reader")).toHaveAttribute("data-page-index", String(index));
  await expect(page.locator(".reader")).toHaveAttribute("data-chrome", "closed");
  await expect(card()).toHaveCount(0);
};
const selectRiver = async () => {
  await press(await word("river"));
  await touch("touchEnd");
  await expect(menu()).toBeVisible();
};

test("a long press selects the word; lookup is one tap away", async () => {
  await selectRiver();
  expect(await quote()).toBe("river");
  await expect(handles()).toHaveCount(2);
  await expect(card()).toHaveCount(0);
  expect(await page.evaluate(() => getSelection().toString())).toBe("");
  await expect(menu().locator("[data-selection-action]").first()).toHaveAttribute("data-selection-action", "lookup");

  await action("lookup").tap();
  await expect(card()).toContainText("river");
  await expect(handles()).toHaveCount(0);
  await expect(menu()).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(card()).toHaveCount(0);
  await expect(handles()).toHaveCount(0);
  await expect(menu()).toBeHidden();
});

test("a glossed word opens its card on a tap and selects only after a longer press", async () => {
  await tap(await word("Serendipity"));
  await expect(card()).toContainText("Serendipity");
  await page.keyboard.press("Escape");
  await expect(card()).toHaveCount(0);

  await press(await word("Serendipity"), 380);
  expect(await quote()).toBeNull();
  await page.waitForTimeout(250);
  await touch("touchEnd");
  await expect(menu()).toBeVisible();
  expect(await quote()).toBe("Serendipity");
});

test("a 320ms pause on a gloss still lifts it away", async () => {
  const at = await word("Serendipity"), before = await page.locator("#article [data-annotation]").count();
  await press(at, 320);
  for (const up of [12, 24, 40, 56]) {
    await touch("touchMove", at[0], at[1] - up);
    await page.waitForTimeout(16);
  }
  await touch("touchEnd");
  await expect.poll(() => page.locator("#article [data-annotation]").count()).toBeLessThan(before);
  expect(await quote()).toBeNull();
});

test("one gesture extends by whole words, across lines and backwards", async () => {
  await pressAndDrag(await word("river"), await word("home", { edge: 0.4 }));
  await expect(menu()).toBeVisible();
  expect(await quote()).toBe("river kept moving and everyone walked home");
  await expect(handles()).toHaveCount(2);

  await tap([196, 700]);
  await pressAndDrag(await word("home"), await word("old", { edge: 0.6 }));
  await expect(menu()).toBeVisible();
  expect(await quote()).toBe("old river kept moving and everyone walked home");
  await expectQuiet();
});

test("dragging into the corner turns the page and keeps selecting", async () => {
  const from = await word("calm", { n: 1 });
  await press(from);
  await glide(from, [300, 700]);
  await glide([300, 700], [388, 842]);
  await expect(page.locator(".reader")).toHaveAttribute("data-page-index", "2");
  await page.waitForTimeout(700);
  await expect(page.locator(".reader")).toHaveAttribute("data-page-index", "2");
  const target = await word("everyone");
  await glide([388, 842], target);
  await touch("touchEnd");
  await expect(menu()).toBeVisible();
  const text = await quote();
  expect(text.startsWith("calm")).toBe(true);
  expect(text.endsWith("everyone")).toBe(true);
});

test("an interrupted drag keeps its words and stops turning", async () => {
  const from = await word("river");
  await press(from);
  await glide(from, await word("walked"));
  await touch("touchMove", 388, 842);
  await touch("touchCancel");
  await expect(menu()).toBeVisible();
  expect(await quote()).toMatch(/^river kept moving/);
  await page.waitForTimeout(500);
  await expectQuiet();
});

test("both handles snap to words, and a line-end space keeps its handle", async () => {
  await selectRiver();
  const grip = (edge) =>
    page.locator(`[data-selection-edge="${edge}"]`).evaluate((el, end) => {
      const b = el.getBoundingClientRect();
      return [b.left + b.width / 2, end ? b.bottom - 6 : b.top + 6];
    }, edge === "end");
  const drag = async (edge, to) => {
    const at = await grip(edge), knob = edge === "end" ? 18 : -18;
    await touch("touchStart", ...at);
    await glide(at, [to[0], to[1] + knob]);
    await touch("touchEnd");
    await expect(menu()).toBeVisible();
  };
  await drag("end", await word("home", { edge: 0.6 }));
  expect(await quote()).toBe("river kept moving and everyone walked home");
  await drag("end", await word("walked", { edge: 0.8 }));
  expect(await quote()).toBe("river kept moving and everyone walked");
  await drag("end", await word("home", { edge: 0.6 }));
  await drag("start", await word("old", { edge: 0.4 }));
  expect(await quote()).toBe("old river kept moving and everyone walked home");
  // Over a gloss the endpoint takes its word instead of freezing.
  const noted = page.locator("#article [data-annotation]", { has: page.locator(".gloss") }).first();
  const gloss = await noted.locator(".gloss").boundingBox();
  await drag("end", [gloss.x + gloss.width / 2, gloss.y + gloss.height / 2]);
  expect((await quote()).endsWith(await noted.locator(".source-text").textContent())).toBe(true);

  const collapsed = await inReader((r) => {
    for (const el of document.querySelectorAll("#article [data-word]")) {
      const next = el.nextElementSibling?.nextElementSibling;
      if (next?.dataset.word && next.getBoundingClientRect().top > el.getBoundingClientRect().bottom - 4) {
        const { sourceBlock, sourceStart, sourceEnd } = el.dataset;
        r.choose(r.anchorFor(sourceBlock, +sourceStart, +sourceEnd + 1));
        return r.selection.quote;
      }
    }
  });
  expect(collapsed).toMatch(/\s$/);
  await expect(handles()).toHaveCount(2);
});

for (const [name, where] of [
  ["left", () => [30, 640]],
  ["middle", () => [196, 640]],
  ["right", () => [365, 640]],
  ["right margin", () => [389, 640]],
  ["top", () => [196, 40]],
  ["a glossed word", () => word("perspicacity", { n: 1 })],
])
  test(`with a selection, a tap on ${name} only cancels`, async () => {
    await selectRiver();
    const at = await where();
    await tap(at);
    await expect.poll(quote).toBeNull();
    await expect(menu()).toBeHidden();
    await expectQuiet();
    if (name === "right") {
      await tap(at);
      await expect(page.locator(".reader")).toHaveAttribute("data-page-index", "2");
    }
  });

test("with a selection, a swipe either way only cancels; the next one turns", async () => {
  for (const [from, to] of [[[340, 640], [60, 640]], [[60, 640], [340, 640]]]) {
    await selectRiver();
    await touch("touchStart", ...from);
    await glide(from, to);
    await touch("touchEnd");
    expect(await quote()).toBeNull();
    await expectQuiet();
  }
  await touch("touchStart", 340, 640);
  await glide([340, 640], [60, 640]);
  await touch("touchEnd");
  await expect(page.locator(".reader")).toHaveAttribute("data-page-index", "2");
});

test("copy, highlight, note and translation use exactly the selected words", async () => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const words = "river kept moving and everyone walked home";
  const select = async () => {
    await pressAndDrag(await word("river"), await word("home"));
    await expect(menu()).toBeVisible();
    expect(await quote()).toBe(words);
  };
  await select();
  await action("copy").tap();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(words);
  expect(await page.evaluate(() => getSelection().toString())).toBe("");

  const sent = page.waitForRequest((r) => r.method() === "POST" && /translate-selection/.test(r.url()));
  await action("translation").tap();
  expect((await sent).postDataJSON().anchor.quote).toBe(words);

  await inReader((r) => r.clearSelection());
  await select();
  const saved = page.waitForRequest((r) => r.method() === "POST" && r.postData()?.includes(words));
  await action("collections-highlight").tap();
  await saved;

  await inReader((r) => r.clearSelection());
  await select();
  await action("notes").tap();
  await expect(page.locator("#tool-panel, dialog[open], .note-composer").filter({ hasText: words }).first()).toBeVisible();
});

test("quick swipes and a press on blank paper never select", async () => {
  for (const index of [2, 3, 4]) {
    await touch("touchStart", 330, 400);
    await glide([330, 400], [70, 400], 4);
    await touch("touchEnd");
    await expect(page.locator(".reader")).toHaveAttribute("data-page-index", String(index));
    expect(await quote()).toBeNull();
  }
  const [, y] = await word("calm");
  await press([380, y], 600);
  await touch("touchEnd");
  expect(await quote()).toBeNull();
});
