import { goPage, pageCount, readerDefaults } from "./reader-helpers.js";
import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page }) => readerDefaults(page));

const provider = `http://127.0.0.1:${process.env.WR_E2E_PROVIDER_PORT || "18768"}`;

const sampleText = [
  "The doctrine, which reveals its origin, shapes the entire argument. It remains central to modern theology.",
  "It is clear that the reasoning of these two men did not carry conviction, since it was felt that the fact that we know things only in their relations does not mean that the knowledge so acquired is merely a relative or unreal knowledge.",
].join("\n\n");

async function enableAI(request, model = "e2e-model") {
  await request.put("/api/ai/config", {
    data: {
      text: {
        enabled: true,
        base_url: provider + "/v1",
        model,
        api_key: "e2e-no-secret",
      },
    },
  });
}

async function create(request, text = sampleText) {
  return (
    await request.post("/api/documents", {
      data: { title: "Grammar mode prototype", text },
    })
  ).json();
}

async function read(page, id) {
  await page.goto("/#/read/" + id);
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
}

async function grammarCalls(request) {
  const value = await (await request.get(provider + "/observed")).json();
  return value.chat.filter((v) => v.task === "grammar-map-batch");
}

test("grammar mode defaults off, prefetches window on toggle, and shows clause attribution & cross-sentence it reference on hover", async ({
  page,
  request,
}, info) => {
  await enableAI(request);
  const before = (await grammarCalls(request)).length;
  const doc = await create(request);
  await read(page, doc.id);

  // Off by default: zero AI calls and hovering does not show hover card or highlights.
  const toggle = page.locator("[data-grammar-mode-toggle]");
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("[data-grammar-window]")).toHaveCount(0);
  await page.locator('.source-unit[data-word="which"]').first().hover();
  await expect(page.locator(".grammar-hover-card")).toBeHidden();
  await expect(page.locator(".linked-grammar")).toHaveCount(0);
  expect((await grammarCalls(request)).length).toBe(before);

  // One-click toggle ON: background prefetch completes without a range picker.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("combobox", { name: "语法分析范围", includeHidden: true })).toHaveCount(0);
  await expect(page.locator("[data-grammar-mode-status]")).toContainText(
    "已就绪 3/3",
  );
  const afterPrefetch = (await grammarCalls(request)).length;
  expect(afterPrefetch - before).toBe(1);
  expect((await grammarCalls(request)).at(-1).sentences).toHaveLength(3);

  // Hover `which`: highlights clause and modified head (`The doctrine`), shows hover card.
  await page.locator('.source-unit[data-word="which"]').first().hover();
  const card = page.locator(".grammar-hover-card");
  await expect(card).toBeVisible();
  await expect(card).toContainText("从句修饰");
  await expect(card).toContainText("修饰对象");
  await expect(card).toContainText("The doctrine");
  await expect(page.locator(".linked-grammar")).not.toHaveCount(0);
  await expect(page.locator(".linked-grammar-target")).not.toHaveCount(0);

  // Hover `that` appositive clause: highlights clause and modified head (`the fact`).
  await page.locator('.source-unit[data-word="we"]').first().hover();
  await expect(card).toBeVisible();
  await expect(card).toContainText("从句修饰");
  await expect(card).toContainText("修饰对象");
  await expect(card).toContainText("the fact");

  // Hover cross-sentence referential `It`: highlights `It` + `The doctrine` in the PRIOR sentence!
  await page.locator('.source-unit[data-word="It"]').first().hover();
  await expect(card).toBeVisible();
  await expect(card).toContainText("代词回指");
  await expect(card).toContainText("回指先行词");
  await expect(card).toContainText("The doctrine");
  await expect(page.locator(".linked-reference")).not.toHaveCount(0);
  const targetTexts = await page
    .locator(".linked-grammar-target")
    .allTextContents();
  expect(targetTexts.join(" ")).toContain("The");
  expect(targetTexts.join(" ")).toContain("doctrine");

  await info.attach("grammar-mode-cross-sentence-it.png", {
    body: await page.screenshot({ fullPage: false }),
    contentType: "image/png",
  });

  // Hover formal `It` in second paragraph: explicitly states formal subject, NO target highlight.
  await page.locator('.source-unit[data-word="It"]').nth(1).hover();
  await expect(card).toBeVisible();
  await expect(card).toContainText("形式主语，无先行词");
  await expect(page.locator(".linked-grammar-target")).toHaveCount(0);

  // Toggle OFF: hides hover card/highlights and disables hover inspection.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(card).toBeHidden();
  await expect(page.locator(".linked-grammar")).toHaveCount(0);
  await expect(page.locator(".linked-grammar-target")).toHaveCount(0);
  await page.locator('.source-unit[data-word="which"]').first().hover();
  await expect(card).toBeHidden();

  // Re-enabling hits cache with zero extra AI calls.
  await toggle.click();
  await expect(page.locator("[data-grammar-mode-status]")).toContainText(
    "已就绪 3/3",
  );
  expect((await grammarCalls(request)).length).toBe(afterPrefetch);
});

test("prefetches two pages ahead only at the forward boundary and fills just the current page on back turns", async ({
  page,
  request,
}) => {
  await enableAI(request);
  const quotes = Array.from({ length: 100 }, (_, i) =>
    `Sentence ${i + 1} states that the doctrine shapes the debate and explains the account in section ${i + 1}.`,
  );
  const text = quotes.join(" ");
  const doc = await create(request, text);
  await read(page, doc.id);
  expect(await pageCount(page)).toBeGreaterThan(5);

  // The same source paragraph spans several pages. Work must follow the visible
  // sentence ranges, not the paragraph's block ID alone.
  const ranges = [];
  for (let i = 0; i <= 5; i++) {
    await goPage(page, i);
    ranges.push(await page.locator("#article .reading-prose [data-block]").evaluateAll(
      nodes => nodes.map(el => [+el.dataset.start, +el.dataset.end]),
    ));
  }
  const pageQuotes = (first, last) => quotes.filter(quote => {
    const start = text.indexOf(quote), end = start + quote.length;
    return ranges.slice(first, last + 1).flat().some(([lo, hi]) => start < hi && end > lo);
  });
  const status = page.locator("[data-grammar-mode-status]");
  let before = (await grammarCalls(request)).length;
  const take = async () => {
    const calls = await grammarCalls(request);
    const sent = calls.slice(before).flatMap(call => call.sentences.map(item => item.source));
    before = calls.length;
    return sent.sort();
  };
  await goPage(page, 1);
  await page.locator("[data-grammar-mode-toggle]").click();
  const initial = pageQuotes(1, 3);
  await expect(status).toContainText(`已就绪 ${initial.length}/${initial.length}`);
  expect(await take()).toEqual(initial.toSorted());
  await page.waitForTimeout(400);
  expect(await take()).toEqual([]);

  await goPage(page, 2);
  const middle = pageQuotes(2, 3).length;
  await expect(status).toContainText(`已就绪 ${middle}/${middle}`);
  expect(await take()).toEqual([]);

  await goPage(page, 3);
  const next = pageQuotes(3, 5);
  await expect(status).toContainText(`已就绪 ${next.length}/${next.length}`);
  expect(await take()).toEqual(next.filter(quote => !initial.includes(quote)).sort());

  await goPage(page, 2);
  const backward = pageQuotes(2, 2).length;
  await expect(status).toContainText(`已就绪 ${backward}/${backward}`);
  expect(await take()).toEqual([]);

  await goPage(page, 0);
  const first = pageQuotes(0, 0);
  await expect(status).toContainText(`已就绪 ${first.length}/${first.length}`);
  expect(await take()).toEqual(first.filter(quote => !initial.includes(quote)).sort());
});

test("reload restores grammar on the current page without paying for uncached neighbors", async ({
  page,
  request,
}) => {
  await enableAI(request);
  const longText = Array.from(
    { length: 40 },
    (_, i) =>
      `Paragraph ${i + 1} states that the doctrine shapes the debate in section ${i + 1}. It remains central to every careful reader of theology in chapter ${i + 1}.`,
  ).join("\n\n");
  const doc = await create(request, longText);
  await read(page, doc.id);
  expect(await pageCount(page)).toBeGreaterThanOrEqual(4);
  await goPage(page, 3);

  const before = (await grammarCalls(request)).length;
  const toggle = page.locator("[data-grammar-mode-toggle]");
  const status = page.locator("[data-grammar-mode-status]");
  const resume = page.getByRole("button", { name: "继续分析" });
  let batchRequests = 0;
  page.on("request", (req) => {
    if (new URL(req.url()).pathname.endsWith("/grammar/batch")) batchRequests++;
  });
  await toggle.click();
  await expect(status).toContainText("已就绪");
  await expect(page.locator("#reader-save")).toHaveText("阅读位置已自动保存");
  const ready = await status.textContent();
  const afterPrefetch = (await grammarCalls(request)).length - before;
  expect(afterPrefetch).toBeGreaterThan(0);
  const batchesBeforeReload = batchRequests;

  await page.reload();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".reader")).toHaveAttribute("data-page-index", "3");
  await expect(status).toHaveText(ready);
  await expect(resume).toBeHidden();
  await page.locator('.source-unit[data-word="states"]:visible').first().hover();
  await expect(page.locator(".grammar-hover-card")).toBeVisible();

  await goPage(page, 0);
  await expect(status).toContainText("本窗口已缓存");
  await expect(page.locator("#reader-save")).toHaveText("阅读位置已自动保存");
  await page.reload();
  await expect(page.locator(".reader")).toHaveAttribute("data-page-index", "0");
  await expect(status).toContainText("本窗口已缓存");
  await expect(resume).toBeVisible();
  expect(batchRequests).toBe(batchesBeforeReload);
  expect((await grammarCalls(request)).length - before).toBe(afterPrefetch);

  await resume.click();
  await expect(status).toContainText("已就绪");
  const afterResume = (await grammarCalls(request)).length - before;
  expect(afterResume).toBeGreaterThan(afterPrefetch);

  const fresh = await create(request, "A different document starts without grammar mode.");
  await read(page, fresh.id);
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await read(page, doc.id);
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await toggle.click();
  await page.reload();
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(status).toBeHidden();
  expect((await grammarCalls(request)).length - before).toBe(afterResume);
});

test("turning grammar mode off keeps sent results and only sends the unsent sentences on reopen", async ({
  page,
  request,
}) => {
  await enableAI(request, "slow-assist");
  const sentences = Array.from(
    { length: 18 },
    (_, i) =>
      `Sentence ${i + 1} states that the doctrine holds in section ${i + 1}.`,
  );
  const doc = await create(request, sentences.join(" "));
  await read(page, doc.id);

  const before = (await grammarCalls(request)).length;
  const sent = async () => (await grammarCalls(request)).slice(before);
  const saved = async () => (
    await (await request.get(`/api/documents/${doc.id}/assists`)).json()
  ).map(assist => assist.anchor.quote);
  const toggle = page.locator("[data-grammar-mode-toggle]");
  const status = page.locator("[data-grammar-mode-status]");
  await toggle.click();
  await expect.poll(async () => (await sent()).length).toBe(3);
  expect(await saved()).toEqual([]);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect.poll(async () => (await saved()).sort()).toEqual(sentences.slice(0, 15).sort());
  expect(await sent()).toHaveLength(3);

  await toggle.click();
  await expect(status).toContainText("已就绪 18/18");
  const calls = await sent();
  expect(calls).toHaveLength(4);
  expect(calls[3].sentences.map(item => item.source)).toEqual(sentences.slice(15));
});

test("turning a page keeps the three in-flight batches and reprioritizes only undispatched sentences", async ({
  page,
  request,
}) => {
  await enableAI(request);
  const doc = await create(request, Array.from(
    { length: 80 },
    (_, i) => `Paragraph ${i} states a clear doctrine about the world and its origins. It explains what a careful reader can conclude from the account in section ${i}.`,
  ).join("\n\n"));
  await read(page, doc.id);
  expect(await pageCount(page)).toBeGreaterThan(3);

  const before = (await grammarCalls(request)).length;
  const submitted = [];
  const cancellations = [];
  const { promise: held, resolve: release } = Promise.withResolvers();
  page.on("request", req => {
    if (req.method() === "DELETE" && req.url().includes("/assist-requests/"))
      cancellations.push(req.url());
  });
  await page.route("**/grammar/batch", async route => {
    submitted.push(route.request().postDataJSON().anchors);
    await held;
    await route.continue();
  });
  const status = page.locator("[data-grammar-mode-status]");
  await page.locator("[data-grammar-mode-toggle]").click();
  try {
    await expect.poll(() => submitted.length).toBe(3);
    expect(submitted.map(batch => batch.length)).toEqual([5, 5, 5]);
    const nextPlan = page.waitForResponse(resp => resp.url().endsWith("/grammar/plan"));
    await page.locator("#reading-edge-next").focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.locator(".reader")).toHaveAttribute("data-page-index", "1");
    await nextPlan;
    await expect(status).toContainText("本窗口 分析中");
    expect(cancellations).toEqual([]);
    expect(submitted).toHaveLength(3);
  } finally {
    release();
  }

  await expect(status).toContainText("已就绪");
  const calls = (await grammarCalls(request)).slice(before);
  const sent = calls.flatMap(call => call.sentences.map(item => item.source));
  expect(calls.length).toBeGreaterThan(3);
  expect(new Set(sent).size).toBe(sent.length);
  const saved = await (await request.get(`/api/documents/${doc.id}/assists`)).json();
  expect(saved.map(item => item.anchor.quote)).toEqual(expect.arrayContaining(
    submitted.slice(0, 3).flatMap(batch => batch.map(anchor => anchor.quote)),
  ));
  expect(cancellations).toEqual([]);
});

test("retry resubmits only failed grammar sentences without turning off grammar mode", async ({
  page,
  request,
}) => {
  await enableAI(request);
  const doc = await create(request,
    "A bird sings. The wind settles. The sky clears. The sun rises. The waves recede. A sailor wakes.",
  );
  await read(page, doc.id);

  let unavailable = true;
  let failedQuotes;
  const submitted = [];
  await page.route("**/grammar/batch", async route => {
    const quotes = route.request().postDataJSON().anchors.map(anchor => anchor.quote);
    submitted.push(quotes);
    if (unavailable && quotes.length === 5) {
      failedQuotes = quotes;
      await route.fulfill({ status: 502, json: { detail: "Provider unavailable" } });
    } else {
      await route.continue();
    }
  });
  const before = (await grammarCalls(request)).length;
  const toggle = page.locator("[data-grammar-mode-toggle]");
  const status = page.locator("[data-grammar-mode-status]");
  const retry = page.getByRole("button", { name: "重试失败项" });
  await toggle.click();
  await expect(status).toContainText("1/6（5 失败）");
  await expect(retry).toBeVisible();
  expect(submitted).toHaveLength(2);

  unavailable = false;
  await retry.click();
  await expect(status).toContainText("已就绪 6/6");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(retry).toBeHidden();
  expect(submitted.slice(2)).toEqual([failedQuotes]);
  const calls = (await grammarCalls(request)).slice(before);
  expect(calls.map(call => call.sentences.length)).toEqual([1, 5]);
  expect(new Set(calls.flatMap(call => call.sentences.map(item => item.source))).size).toBe(6);
});
