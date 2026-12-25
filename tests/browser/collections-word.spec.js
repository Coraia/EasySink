import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { enableAll, goPage, pageCount, pageIndex, read, readerDefaults, requireDigitalPdf, resetUsageFeedbackWords } from "./reader-helpers.js";

const provider = `http://127.0.0.1:${process.env.WR_E2E_PROVIDER_PORT || "18768"}`;

test.beforeEach(async ({ page, request }) => {
  await readerDefaults(page);
  await enableAll(request);
  await request.patch("/api/profile", {
    data: { density: 0, vocab_size: 8000, l1_enabled: false },
  });
  page.__collectionErrors = [];
  page.on("pageerror", (error) => page.__collectionErrors.push(error.message));
  page.on("console", (message) => {
    if (/Optional feature failed|^Plugin /.test(message.text()))
      page.__collectionErrors.push(message.text());
  });
});

test.afterEach(async ({ page, request }, info) => {
  try {
    await info.attach("reader-state.png", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    expect(page.__collectionErrors).toEqual([]);
  } finally {
    const response = await request.put("/api/ai/config", {
      data: { text: { enabled: false, clear_key: true } },
    });
    expect(response.ok()).toBeTruthy();
    const config = await response.json();
    expect(config.text).toMatchObject({
      enabled: false, has_api_key: false, available: false,
    });
    const profile = await (await request.get("/api/profile")).json();
    expect(profile.l1_available).toBe(false);
    await info.attach("shared-ai-cleanup.json", {
      body: JSON.stringify({ text: config.text, l1_available: profile.l1_available }, null, 2),
      contentType: "application/json",
    });
  }
});

test("PDF usage feedback updates glosses without reloading the reader", async ({ page, request }) => {
  await requireDigitalPdf(request);
  const buffer = execFileSync(".venv/bin/python", ["-c",
    "import sys; sys.path.insert(0, 'tests'); from pdf_prose_fixture import pdf_fixture; sys.stdout.buffer.write(pdf_fixture('annotation-feedback'))"]);
  const imported = await request.post("/api/pdf/imports", {multipart: {
    engine: "digital", file: {name: "annotation-feedback.pdf", mimeType: "application/pdf", buffer},
  }});
  expect(imported.ok()).toBeTruthy();
  const {book_id} = await imported.json();
  const book = async () => (await (await request.get(`/api/pdf/books/${book_id}`)).json()).pdf;
  await expect.poll(async () => (await book()).ready_pages).toBe(1);
  const [{doc_id}] = (await book()).ranges;
  await page.setViewportSize({width: 1060, height: 650});
  await read(page, doc_id);
  const start = await pageIndex(page), end = (await pageCount(page)) - 1;
  expect(end).toBeGreaterThan(start);
  const word = (target) => page.locator(`#article [data-word="${target}"]`);
  const gloss = (target) => page.locator("#article").evaluate((article, target) => {
    const annotated = article.querySelector(`[data-target="${target}"]`);
    if (!annotated) return "";
    const index = annotated.dataset.annotation;
    return [...article.querySelectorAll(`.gloss[data-annotation="${index}"], [data-annotation="${index}"] .gloss`)]
      .map(node => node.textContent).join("").trim().replace(/^[〈\s]+|[〉\s]+$/g, "");
  }, target);
  const need = page.locator('[data-usage-action="need"]');
  const close = page.getByRole("button", {name: "关闭注释", exact: true});
  const feedbackPath = "/api/collections/usage-feedback";
  const mark = async (target) => {
    await word(target).click();
    await expect(need).toBeEnabled();
    await page.getByRole("button", {name: "调整生效范围"}).click();
    await page.getByLabel("生效范围", {exact: true}).selectOption("pending");
    await need.click();
  };
  await word("conviction").click();
  const known = page.locator('[data-usage-action="known"]');
  await known.click();
  await expect(known).toHaveAttribute("aria-pressed", "true");
  await close.click();
  expect(await gloss("conviction")).toBe("");
  const statePath = `**/api/collections/state/${doc_id}`;
  await page.route(statePath, route => route.fulfill({status: 503}));
  const saved = page.waitForResponse(response => response.url().endsWith(feedbackPath));
  await mark("conviction");
  const response = await saved;
  expect(response.ok()).toBeTruthy();
  const {state: visible} = await response.json();
  await expect.poll(() => gloss("conviction")).toBe(visible.preference_note);
  expect(await pageIndex(page)).toBe(start);
  await page.unroute(statePath);
  await page.locator("[data-state-retry]").click();
  await expect(need).toHaveAttribute("aria-pressed", "true");
  await close.click();

  await goPage(page, end);
  expect(await gloss("unaided")).toBe("");
  let release, intercept;
  const held = new Promise(resolve => { release = resolve; });
  const intercepted = new Promise(resolve => { intercept = resolve; });
  await page.route(`**${feedbackPath}`, async route => {
    intercept();
    await held;
    await route.continue();
  }, {times: 1});
  const offPageSave = page.waitForResponse(result => result.url().endsWith(feedbackPath));
  try {
    await mark("unaided");
    await intercepted;
    await close.click();
    await expect(page.locator(".annotation-pop")).toBeVisible();
    await expect(page.locator(".collections-status")).toContainText("正在保存，完成后才能关闭或切换卡片");
  } finally {
    release();
  }
  const offPageResponse = await offPageSave;
  expect(offPageResponse.ok()).toBeTruthy();
  const {state: offPage} = await offPageResponse.json();
  await expect(need).toHaveAttribute("aria-pressed", "true");
  await close.click();
  await expect(page.locator(".annotation-pop")).toHaveCount(0);
  await goPage(page, start);
  await expect(word("unaided")).toHaveCount(0);
  await goPage(page, end);
  await expect.poll(() => gloss("unaided")).toBe(offPage.preference_note);
});

test("a dense PDF with page furniture shows a saved gloss on the open spread", async ({ page, request }, info) => {
  await requireDigitalPdf(request);
  const buffer = execFileSync(".venv/bin/python", ["-c",
    "import sys; sys.path.insert(0, 'tests'); from pdf_prose_fixture import pdf_fixture; sys.stdout.buffer.write(pdf_fixture('annotation-pending'))"]);
  const imported = await request.post("/api/pdf/imports", {multipart: {
    engine: "digital", file: {name: "annotation-pending.pdf", mimeType: "application/pdf", buffer},
  }});
  expect(imported.ok()).toBeTruthy();
  const {book_id} = await imported.json();
  const book = async () => (await (await request.get(`/api/pdf/books/${book_id}`)).json()).pdf;
  await expect.poll(async () => (await book()).ready_pages).toBe(3);
  const [{doc_id}] = (await book()).ranges;
  const document = async () => (await (await request.get(`/api/documents/${doc_id}?compact=true`)).json());
  expect((await document()).blocks.some(block => block.page_furniture?.length)).toBe(true);
  await page.setViewportSize({width: 1060, height: 650});
  await read(page, doc_id);
  const start = await pageIndex(page);
  const word = page.locator('#article [data-word="beyond"]').first();
  const {source, inlineGap, reserved, firstWord} = await word.evaluate(node => {
    const source = [node.dataset.sourceBlock, +node.dataset.sourceStart, +node.dataset.sourceEnd];
    const next = document.querySelector(`#article [data-source-block="${source[0]}"][data-source-start="${source[2] + 1}"]`);
    const here = node.getBoundingClientRect(), there = next.getBoundingClientRect();
    const first = document.querySelector("#article [data-word]");
    return {source, inlineGap: here.top === there.top ? there.left - here.right : Infinity,
      reserved: Boolean(node.closest(".annotation-slot, .annotation")),
      firstWord: [first.dataset.sourceBlock, first.dataset.sourceStart]};
  });
  expect(reserved).toBe(false);
  expect(inlineGap).toBeLessThan(10);
  const annotation = page.locator('#article [data-target="beyond"]').filter({has:
    page.locator(`[data-source-block="${source[0]}"][data-source-start="${source[1]}"]`),
  }).or(page.locator(`#article [data-target="beyond"][data-source-block="${source[0]}"][data-source-start="${source[1]}"]`));
  const glossLocator = () => page.locator('#article .gloss:visible');
  const glossText = () => page.locator("#article").evaluate((article, [block, start]) => {
    const wordEl = article.querySelector(`[data-source-block="${block}"][data-source-start="${start}"][data-word]`);
    const host = wordEl?.closest("[data-annotation]") || wordEl;
    const index = host?.dataset.annotation;
    if (index === undefined) return "";
    return [...article.querySelectorAll(`.gloss[data-annotation="${index}"], [data-annotation="${index}"] .gloss`)]
      .map(node => node.textContent).join("").trim().replace(/^[〈\s]+|[〉\s]+$/g, "");
  }, source);
  await page.evaluate(source => {
    const article = document.querySelector("#article");
    window.annotationTrace = [];
    const observe = () => {
      const word = article.querySelector(`[data-source-block="${source[0]}"][data-source-start="${source[1]}"][data-word]`);
      const annotation = word?.closest(".annotation") || word;
      const index = annotation?.dataset.annotation;
      const gloss = index !== undefined
        ? [...article.querySelectorAll(`.gloss[data-annotation="${index}"], [data-annotation="${index}"] .gloss`)].map(n => n.textContent).join("")
        : "";
      const state = {className: annotation?.className, gloss};
      if (JSON.stringify(state) !== JSON.stringify(window.annotationTrace.at(-1)?.state))
        window.annotationTrace.push({ms: performance.now(), state});
    };
    observe();
    new MutationObserver(observe).observe(article, {attributes: true, childList: true, subtree: true});
  }, source);
  const need = page.locator('[data-usage-action="need"]');
  await word.click();
  await expect(need).toBeEnabled();
  const saved = page.waitForResponse(response => response.url().endsWith("/api/collections/usage-feedback"));
  await need.click();
  const response = await saved;
  expect(response.ok()).toBeTruthy();
  const {state} = await response.json();
  expect((await document()).blocks.find(block => block.id === source[0]).fragments)
    .toContainEqual(expect.objectContaining({start: source[1], end: source[2], forced: true, note: state.preference_note}));
  try {
    await expect.poll(glossText).toContain(state.preference_note);
    await expect(annotation).not.toHaveClass(/annotation-pending/);
    expect(await pageIndex(page)).toBe(start);
    expect(await page.locator("#article [data-word]").first().evaluate(node =>
      [node.dataset.sourceBlock, node.dataset.sourceStart])).toEqual(firstWord);
    expect(await glossLocator().first().evaluate(gloss => {
      const ink = node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return [...range.getClientRects()];
      };
      return [...gloss.closest(".page-leaf").querySelectorAll("[data-word]")].some(word =>
        ink(word).some(a => ink(gloss).some(b =>
          Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
          Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1)));
    })).toBe(false);
  } finally {
    const close = page.getByRole("button", {name: "关闭注释", exact: true});
    if (await close.isVisible()) await close.click();
    await info.attach("visible-annotation-trace.json", {
      body: JSON.stringify(await page.evaluate(() => window.annotationTrace)),
      contentType: "application/json",
    });
  }
  await expect.poll(glossText).toContain(state.preference_note);

  // #164: dismissing the gloss on a PDF with page furniture keeps the target word
  // pinned (#51) while refilling the trailing whitespace via AnnotationReflow.
  const beforeDismiss = await page.locator(`#article [data-source-block="${source[0]}"][data-source-start="${source[1]}"][data-word]`).boundingBox();
  await page.locator(`#article [data-source-block="${source[0]}"][data-source-start="${source[1]}"][data-word]`).click();
  const known = page.locator('[data-usage-action="known"]');
  await expect(known).toBeEnabled();
  await known.click();
  await expect(known).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", {name: "关闭注释", exact: true}).click();
  await expect(page.locator("#article")).not.toHaveAttribute("data-reflow-phase", /preparing|playing/);
  await expect.poll(glossText).toBe("");
  const afterDismiss = await page.evaluate(source => {
    const target = document.querySelector(`#article [data-source-block="${source[0]}"][data-source-start="${source[1]}"][data-word]`);
    const next = document.querySelector(`#article [data-source-block="${source[0]}"][data-source-start="${source[2] + 1}"][data-word]`);
    const t = target?.getBoundingClientRect(), n = next?.getBoundingClientRect();
    return {
      x: t?.x, y: t?.y,
      gap: t && n && Math.abs(t.top - n.top) < 6 ? n.left - t.right : null,
    };
  }, source);
  expect(Math.abs(afterDismiss.x - beforeDismiss.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(afterDismiss.y - beforeDismiss.y)).toBeLessThanOrEqual(2);
  expect(afterDismiss.gap).not.toBeNull();
  expect(afterDismiss.gap).toBeLessThan(14);
});

test("an EPUB blockquote immediately shows a saved gloss without closing the card", async ({ page, request }) => {
  const buffer = execFileSync(".venv/bin/python", ["tests/browser/epub_fixtures.py", "nested-semantic"]);
  const imported = await request.post("/api/import", {multipart: {
    file: {name: "nested-semantic.epub", mimeType: "application/epub+zip", buffer},
  }});
  expect(imported.ok()).toBeTruthy();
  const {chapters: [{doc_id}]} = await imported.json();
  await page.setViewportSize({width: 1060, height: 650});
  await read(page, doc_id);
  await pageCount(page);
  await expect(page.locator(".reader")).toHaveAttribute("data-page-layout", "single");
  const word = page.locator('#article blockquote [data-word="statement"]');
  await expect(word.locator("xpath=ancestor::*[@data-annotation-slot or @data-annotation]")).toHaveCount(0);
  await word.click();
  const card = page.locator(".annotation-pop");
  const need = card.locator('[data-usage-action="need"]');
  await expect(need).toBeEnabled();
  const saved = page.waitForResponse(response => response.url().endsWith("/api/collections/usage-feedback"));
  await need.click();
  const response = await saved;
  expect(response.ok()).toBeTruthy();
  const {state} = await response.json();
  const marker = page.locator('#article blockquote [data-target="statement"]');
  await expect(marker.locator(".gloss")).toContainText(state.preference_note);
  await expect(marker.locator(".gloss")).toBeVisible();
  await expect(marker).not.toHaveClass(/annotation-pending/);
  await expect(card).toBeVisible();
  await card.getByRole("button", {name: "关闭注释", exact: true}).click();
  await expect(marker.locator(".gloss")).toBeVisible();
});

test("the source dictionary card opens a phrase member without changing the phrase or saving it", async ({
  page,
  request,
}, info) => {
  await request.patch("/api/profile", { data: { density: 15 } });
  const doc = await (await request.post("/api/documents", {
    data: {
      title: "Phrase member reading acceptance",
      text: "We wanted to break the ice before the conversation began.",
    },
  })).json();
  await read(page, doc.id);
  const phrase = page.locator('#article .annotation[data-kind="phrase"]');
  await expect(phrase).toContainText("break the ice");
  await phrase.click();
  await expect(page.locator(".annotation-pop h3")).toHaveText("break the ice");
  const dictionary = page.locator(".annotation-pop .dictionary-candidates");
  await expect(dictionary).toBeVisible();
  await expect(dictionary).toContainText("通用候选");
  await dictionary.getByText("单独查词", { exact: true }).click();
  await dictionary.getByRole("button", { name: "ice", exact: true }).click();
  await expect(page.locator(".annotation-pop h3")).toHaveText("ice");
  await expect(page.locator(".annotation-pop .dictionary-candidates")).toBeVisible();
  await expect(page.locator("[data-collection-word]")).toHaveAttribute("aria-label", "收藏词语");
  await expect(page.locator("[data-collection-word]")).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: "关闭注释", exact: true }).click();
  await expect(phrase).toContainText("break the ice");
  const state = await (await request.get(`/api/collections/state/${doc.id}`)).json();
  expect(state.items).toEqual([]);
  expect(state.feedback).toEqual([]);
  await info.attach("phrase-member-state.json", {
    body: JSON.stringify(state, null, 2),
    contentType: "application/json",
  });
});

test("adopting an unsaved word updates only its occurrence, undo restores it, and personal meaning stays independent", async ({
  page,
  request,
}, info) => {
  await request.put("/api/ai/config", {
    data: { text: {
      enabled: true,
      base_url: provider + "/v1",
      model: "e2e-model",
      api_key: "e2e-no-secret",
    } },
  });
  const doc = await (await request.post("/api/documents", {
    data: {
      title: "Independent adopted explanation acceptance",
      text: "The reasoning did not carry conviction, since knowledge is acquired in relations.\n\nShe spoke with conviction about the future.",
    },
  })).json();
  await read(page, doc.id);
  const occurrences = page.locator('#article [data-word="conviction"]');
  await expect(occurrences).toHaveCount(2);
  await occurrences.nth(1).click();
  await expect(page.locator(".annotation-pop .dictionary-candidates")).toBeVisible();
  const otherDictionary = await page.locator(".annotation-pop .dictionary-candidates").innerText();
  await page.getByRole("button", { name: "关闭注释", exact: true }).click();
  await occurrences.first().click();
  await expect(page.locator(".annotation-pop .dictionary-candidates")).toBeVisible();
  await page.locator("[data-retained]").click();
  await expect(page.locator("[data-retained]")).toHaveAttribute("aria-pressed", "true");
  const retained = page.locator('#article [data-target="conviction"]');
  await expect(retained).toHaveCount(1);
  const glossText = async () =>
    page.evaluate(() => {
      const target = document.querySelector('#article [data-target="conviction"]');
      if (!target) return "";
      const direct = target.querySelector(".gloss");
      if (direct) return direct.textContent.trim().replace(/^[〈\s]+|[〉\s]+$/g, "");
      const idx = target.dataset.annotation;
      if (idx === undefined) return "";
      return [
        ...document.querySelectorAll(
          `#article .page-leaf .gloss[data-annotation="${idx}"], #article .page-leaf [data-annotation="${idx}"] .gloss`,
        ),
      ]
        .map((node) => node.textContent)
        .join("")
        .trim()
        .replace(/^[〈\s]+|[〉\s]+$/g, "");
    });
  const isolationChecks = [];
  const verifyOtherOccurrence = async (phase) => {
    if (await page.locator(".annotation-pop").isVisible())
      await page.getByRole("button", { name: "关闭注释", exact: true }).click();
    await expect(occurrences).toHaveCount(2);
    await occurrences.nth(1).click();
    await expect(page.locator(".annotation-pop h3")).toHaveText("conviction");
    await expect(page.getByRole("button", { name: "解释这里的意思", exact: true })).toBeEnabled();
    await expect(page.locator(".collections-current-meaning")).toBeHidden();
    await expect(page.locator("[data-context-adopt]")).toBeHidden();
    await expect(page.locator(".annotation-pop .dictionary-candidates")).toHaveText(otherDictionary, { useInnerText: true });
    isolationChecks.push({ phase, occurrence: 2, dictionary: otherDictionary, adopted: false });
    await info.attach(`other-occurrence-${phase}.png`, {
      body: await page.screenshot(), contentType: "image/png",
    });
    await page.getByRole("button", { name: "关闭注释", exact: true }).click();
    await retained.click();
    await expect(page.locator(".collections-current-meaning")).toContainText("令人信服");
    await expect(page.getByRole("button", { name: "已用于此处释义", exact: true })).toBeDisabled();
    await expect.poll(glossText).toBe("令人信服");
  };
  await expect.poll(glossText).not.toBe("");
  const originalGloss = await glossText();
  await page.getByRole("button", { name: "解释这里的意思", exact: true }).click();
  await expect(page.locator(".context-result")).toContainText("令人信服");
  await page.getByRole("button", { name: "用于此处释义", exact: true }).click();
  await expect.poll(glossText).toBe("令人信服");
  await expect(page.locator(".collections-current-meaning")).toContainText("令人信服");
  await expect(page.locator("[data-collection-word]")).toHaveAttribute("aria-label", "收藏词语");
  await expect(page.locator("[data-collection-word]")).toHaveAttribute("aria-pressed", "false");
  let state = await (await request.get(`/api/collections/state/${doc.id}`)).json();
  expect(state.items).toEqual([]);
  expect(state.feedback).toHaveLength(1);
  expect(state.feedback[0].understood).not.toBe(true);
  await page.locator("#toast").getByRole("button", { name: "撤销", exact: true }).click();
  await expect.poll(glossText).toBe(originalGloss);
  // Undo is outside the word card, so the reader closes that card on pointerdown.
  await retained.click();
  await expect(page.locator(".collections-current-meaning")).toBeHidden();
  await page.getByRole("button", { name: "用于此处释义", exact: true }).click();
  await expect.poll(glossText).toBe("令人信服");
  await verifyOtherOccurrence("after-readoption");
  await page.locator("[data-collection-word]").click();
  await expect(page.locator("[data-collection-word]")).toHaveAttribute("aria-label", "取消收藏词语");
  await expect(page.locator("[data-collection-word]")).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "我的释义 / 已存解释", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "收藏详情", exact: true });
  await editor.getByRole("textbox", { name: "我的释义", exact: true }).fill("我的理解：论证产生的说服力。");
  await expect(editor.locator("[data-save-status]")).toHaveText("已保存");
  await editor.getByRole("button", { name: "关闭", exact: true }).click();
  await retained.click();
  await page.getByRole("button", { name: "我的释义 / 已存解释", exact: true }).click();
  await expect(editor.getByRole("textbox", { name: "我的释义", exact: true })).toHaveValue("我的理解：论证产生的说服力。");
  await editor.getByRole("button", { name: "关闭", exact: true }).click();
  await retained.click();
  await page.locator("[data-collection-word]").click();
  await expect(page.locator("[data-collection-word]")).toHaveAttribute("aria-label", "收藏词语");
  await expect(page.locator("[data-collection-word]")).toHaveAttribute("aria-pressed", "false");
  await expect.poll(glossText).toBe("令人信服");
  await page.reload();
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  await expect(retained).toHaveCount(1);
  await expect.poll(glossText).toBe("令人信服");
  await verifyOtherOccurrence("after-reload");
  state = await (await request.get(`/api/collections/state/${doc.id}`)).json();
  expect(state.items).toEqual([]);
  expect(state.feedback).toHaveLength(1);
  expect(state.feedback[0].understood).not.toBe(true);
  await info.attach("adoption-after-uncollect.json", {
    body: JSON.stringify({ scope: "real Reader and API with deterministic local model fixture", originalGloss, isolationChecks, state }, null, 2),
    contentType: "application/json",
  });
});

test("single-word known defaults to whole-word scope while keeping dictionary phrases independent", async ({
  page,
  request,
}) => {
  await request.patch("/api/profile", {
    data: { density: 15, vocab_size: 1000, l1_enabled: false, repeat: true },
  });
  const doc = await (
    await request.post("/api/documents", {
      data: {
        title: "Whole-word default scope acceptance",
        text: "It is very ubiquitous, and it is still ubiquitous here, so we can just see it too. We had to break the ice, while the ice was still there for us.",
      },
    })
  ).json();
  await read(page, doc.id);

  // Case A: single word defaults to whole-word scope even between stop words/punctuation.
  const ubiquitousAnnos = page.locator('#article .annotation[data-target="ubiquitous"]');
  await expect(ubiquitousAnnos).toHaveCount(2);
  await ubiquitousAnnos.first().click();

  await expect(page.locator("[data-usage-label]")).toHaveText("范围：整个词 ubiquitous");
  await expect(page.locator("[data-usage-status]")).toHaveText("未反馈");

  const known = page.getByRole("button", {
    name: "认识：后续该词或短语不再自动标注",
    exact: true,
  });
  await known.click();
  await expect(page.locator("[data-usage-status]")).toHaveText("已认识 · 全书生效");
  await expect(page.locator("[data-usage-status]")).not.toContainText("等待确认范围");
  await expect(ubiquitousAnnos).toHaveCount(0);

  await page.getByRole("button", { name: "关闭注释", exact: true }).click();
  await page.reload();
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  await expect(ubiquitousAnnos).toHaveCount(0);

  // Resetting via "恢复自动" restores both occurrences.
  await page.locator('#article [data-word="ubiquitous"]').first().click();
  await page.getByRole("button", { name: "恢复自动判断", exact: true }).click();
  await expect(page.locator("[data-usage-status]")).toHaveText("未反馈");
  await page.getByRole("button", { name: "关闭注释", exact: true }).click();
  await expect(ubiquitousAnnos).toHaveCount(2);

  // Case B: marking member word "ice" known suppresses standalone "ice" without suppressing "break the ice".
  const phrase = page.locator('#article .annotation[data-kind="phrase"]');
  await expect(phrase).toContainText("break the ice");
  await expect(page.locator('#article .annotation[data-target="ice"]')).toHaveCount(1);

  await phrase.click();
  const dictionary = page.locator(".annotation-pop .dictionary-candidates");
  await dictionary.getByText("单独查词", { exact: true }).click();
  await dictionary.getByRole("button", { name: "ice", exact: true }).click();
  await expect(page.locator(".annotation-pop h3")).toHaveText("ice");
  await expect(page.locator("[data-usage-label]")).toHaveText("范围：整个词 ice");
  await known.click();
  await expect(page.locator("[data-usage-status]")).toHaveText("已认识 · 全书生效");
  await page.getByRole("button", { name: "关闭注释", exact: true }).click();

  await expect(phrase).toContainText("break the ice");
  await expect(page.locator('#article .annotation[data-target="ice"]')).toHaveCount(0);

  await page.reload();
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  await expect(phrase).toContainText("break the ice");
  await expect(page.locator('#article .annotation[data-target="ice"]')).toHaveCount(0);
});

test("dismissing one gloss preserves dotted underlines on other remaining annotations on the page", async ({
  page,
  request,
}) => {
  await request.patch("/api/profile", { data: { density: 15, vocab_size: 1000, l1_enabled: false, repeat: true } });
  const filler = "the old man sat by the open door and read the book in the quiet room for a long time ";
  const doc = await (await request.post("/api/documents", {
    data: {
      title: "Reflow underline preservation",
      text: `It was a ubiquitous sight while ${filler}and then an ephemeral note appeared as ${filler}at the end of the day.`,
    },
  })).json();
  await read(page, doc.id);
  await expect(page.locator('#article .annotation[data-target="ubiquitous"]')).toHaveCount(1);
  await expect(page.locator('#article .annotation[data-target="ephemeral"]')).toHaveCount(1);

  await page.locator('#article [data-word="ubiquitous"]').click();
  const known = page.getByRole("button", {
    name: "认识：后续该词或短语不再自动标注",
    exact: true,
  });
  await expect(known).toBeEnabled();
  await known.click();
  await expect(page.locator("[data-usage-status]")).toHaveText("已认识 · 全书生效");
  await page.getByRole("button", { name: "关闭注释", exact: true }).click();
  await expect(page.locator("#article")).not.toHaveAttribute("data-reflow-phase", /preparing|playing/);

  const underlineState = () => page.evaluate(() => {
    const word = document.querySelector('#article [data-word="ephemeral"]');
    if (!word) return null;
    const key = word.dataset.reflowKey;
    const ghost = key ? document.querySelector(`#article .annotation-reflow-ghosts [data-reflow-visual="${CSS.escape(key)}"]`) : null;
    const visible = ghost && word.classList.contains("reflow-moving") ? ghost : word;
    const css = getComputedStyle(visible);
    const hasDottedBorder = css.borderBottomStyle === "dotted" && parseFloat(css.borderBottomWidth) > 0;
    const hasDottedTextDeco = css.textDecorationLine.includes("underline") && css.textDecorationStyle === "dotted";
    return {
      isGhost: visible === ghost,
      hasUnderline: hasDottedBorder || hasDottedTextDeco,
      borderBottomStyle: css.borderBottomStyle,
      textDecorationLine: css.textDecorationLine,
      textDecorationStyle: css.textDecorationStyle,
    };
  });

  await expect.poll(async () => (await underlineState())?.hasUnderline).toBe(true);

  // Triggering pointerdown on the article clears settled ghosts (finish()); the
  // underlying reflowed DOM node must still show its dotted underline.
  await page.locator("#article").click({ position: { x: 120, y: 360 } });
  await expect.poll(async () => {
    const s = await underlineState();
    return Boolean(s && !s.isGhost && s.hasUnderline);
  }).toBe(true);
});

test("PDF spread with furniture and list-block supports need gloss and quick-dismiss", async ({
  page,
  request,
}) => {
  const errors = [];
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", e => errors.push("PAGEERROR: " + e.message));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => localStorage.setItem("wr2:page-layout", JSON.stringify("double")));
  await requireDigitalPdf(request);
  const buffer = execFileSync(".venv/bin/python", ["-c",
    "import sys; sys.path.insert(0, 'tests'); from pdf_prose_fixture import pdf_fixture; sys.stdout.buffer.write(pdf_fixture('dense-furniture'))"]);
  const imported = await request.post("/api/pdf/imports", {multipart: {
    engine: "digital", file: {name: "dense-furniture.pdf", mimeType: "application/pdf", buffer},
  }});
  expect(imported.ok()).toBeTruthy();
  const { book_id } = await imported.json();
  const book = async () => (await (await request.get(`/api/pdf/books/${book_id}`)).json()).pdf;
  await expect.poll(async () => (await book()).ready_pages).toBe(3);
  const [{ doc_id }] = (await book()).ranges;
  await page.route(new RegExp(`/api/documents/${doc_id}(?:\\?|$)`), async route => {
    const resp = await route.fetch();
    const json = await resp.json();
    const bodyBlocks = json.blocks.filter(b => !b.pdf_role);
    if (bodyBlocks[1]) bodyBlocks[1].type = "list-item";
    await route.fulfill({ response: resp, json });
  });
  await read(page, doc_id);
  await expect(page.locator("#article .list-block").first()).toBeVisible();
  await expect(page.locator("#article .pdf-page-furniture").first()).toBeVisible();

  const target = await page.evaluate(() => {
    const words = [...document.querySelectorAll('#article p [data-word]')].filter(n => n.dataset.word.length >= 6);
    const pick = words[2] || words[0];
    return { word: pick.dataset.word, block: pick.dataset.sourceBlock, start: pick.dataset.sourceStart };
  });
  const word = () => page.locator(`#article [data-source-block="${target.block}"][data-source-start="${target.start}"][data-word]`);
  await word().click();
  const need = page.locator('[data-usage-action="need"]');
  await expect(need).toBeEnabled();
  await need.click();
  await page.waitForTimeout(1000);
  if (errors.length) console.log("NEED_ERRORS:", errors);
  const glosses = () => page.locator('#article .gloss').count();
  await expect.poll(glosses).toBeGreaterThan(0);

  await page.getByRole("button", { name: "关闭注释", exact: true }).click();
  await word().hover();
  await page.locator("[data-gloss-dismiss]").click();
  await page.waitForTimeout(1000);
  if (errors.length) console.log("DISMISS_ERRORS:", errors);
  await expect.poll(glosses).toBe(0);
  expect(errors).toEqual([]);
});

test("usage feedback coalesces state/doc refetch into a single draw and surfaces refresh errors honestly", async ({
  page,
  request,
}) => {
  await request.patch("/api/profile", { data: { density: 0 } });
  const created = await request.post("/api/documents", {
    data: {
      title: "Usage feedback refetch regression",
      text: "The quiet village keeps a careful lantern near the wooden bridge every autumn evening.",
    },
  });
  expect(created.ok()).toBeTruthy();
  const doc = await created.json();
  try {
    await read(page, doc.id);

    let stateFetches = 0;
    let docFetches = 0;
    let failNextDocFetch = false;
    await page.route(`**/api/collections/state/${doc.id}*`, async (route) => {
      stateFetches += 1;
      await route.continue();
    });
    await page.route(`**/api/documents/${doc.id}?compact=true*`, async (route) => {
      docFetches += 1;
      if (failNextDocFetch) {
        failNextDocFetch = false;
        await route.fulfill({ status: 503, json: { detail: "Document refresh unavailable" } });
        return;
      }
      await route.continue();
    });

    const target = page.locator('#article [data-word="lantern"]').first();
    await target.click();
    await expect(page.locator('.annotation-pop [data-usage-action="need"]')).toBeEnabled();

    stateFetches = 0;
    docFetches = 0;
    await page.locator('.annotation-pop [data-usage-action="need"]').click();
    await expect(page.locator('.annotation-pop [data-usage-action="need"]')).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#article")).not.toHaveAttribute("data-reflow-phase", /preparing|playing/);
    expect(stateFetches).toBe(1);
    expect(docFetches).toBe(1);

    stateFetches = 0;
    docFetches = 0;
    await page.locator('.annotation-pop [data-usage-action="known"]').click();
    await expect(page.locator('.annotation-pop [data-usage-action="known"]')).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#article")).not.toHaveAttribute("data-reflow-phase", /preparing|playing/);
    expect(stateFetches).toBe(1);
    expect(docFetches).toBe(1);

    failNextDocFetch = true;
    await page.locator('.annotation-pop [data-usage-action="need"]').click();
    await expect(page.locator("#toast")).toContainText("已保存，当前页未更新");
    await page.locator("#toast button").click();
  } finally {
    await resetUsageFeedbackWords(request, doc, ["lantern"]);
    await request.delete(`/api/documents/${doc.id}`);
  }
});
