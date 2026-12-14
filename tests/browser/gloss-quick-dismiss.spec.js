import { test, expect } from "@playwright/test";
import {
  enableAll,
  goPage,
  pageCount,
  read,
  readerDefaults,
  resetUsageFeedbackWords as resetWords,
  tools,
} from "./reader-helpers.js";

const provider = `http://127.0.0.1:${process.env.WR_E2E_PROVIDER_PORT || "18768"}`;

async function visibleGlossCount(page, target) {
  return page.locator("#article").evaluate((article, wanted) => {
    const indices = new Set();
    const low = wanted?.toLowerCase();
    for (const node of article.querySelectorAll(".page-leaf [data-annotation]")) {
      const targetAttr = node.dataset.target?.toLowerCase() || "";
      const aria = node.getAttribute("aria-label")?.toLowerCase() || "";
      const sourceText = node.querySelector(".source-text")?.textContent?.trim().toLowerCase() || "";
      const selfText = node.matches("[data-word]") ? node.textContent.trim().toLowerCase() : "";
      if (
        low &&
        targetAttr !== low &&
        targetAttr !== `phrase:${low}` &&
        sourceText !== low &&
        selfText !== low &&
        !aria.startsWith(`${low}：`)
      )
        continue;
      const idx = node.dataset.annotation;
      const glosses = article.querySelectorAll(
        `.page-leaf [data-annotation="${idx}"] .gloss, .page-leaf .gloss[data-annotation="${idx}"]`,
      );
      for (const gloss of glosses) {
        if (gloss.classList.contains("annotation-gloss-space")) continue;
        const rect = gloss.getBoundingClientRect();
        const style = getComputedStyle(gloss);
        if (rect.width > 0 && rect.height > 0 && style.visibility !== "hidden") {
          indices.add(idx);
          break;
        }
      }
    }
    return indices.size;
  }, target);
}

test.beforeEach(async ({ page, request }) => {
  await readerDefaults(page);
  await enableAll(request);
  await request.patch("/api/profile", {
    data: { density: 15, vocab_size: 1000, l1_enabled: false, repeat: true },
  });
  page.__errors = [];
  page.__resetTasks = [];
  page.on("pageerror", (error) => page.__errors.push(error.message));
  page.on("console", (message) => {
    if (/Optional feature failed|^Plugin /.test(message.text()))
      page.__errors.push(message.text());
  });
});

test.afterEach(async ({ page, request }) => {
  try {
    expect(page.__errors).toEqual([]);
  } finally {
    await enableAll(request);
    for (const task of page.__resetTasks || []) await task();
    await request.put("/api/ai/config", {
      data: { text: { enabled: false, clear_key: true } },
    });
  }
});

test("curated glosses survive stored feedback and have no dismiss action", async ({
  page,
  request,
}) => {
  const term = "communicatio idiomatum";
  const doc = await (
    await request.post("/api/documents", {
      data: { title: "Curated glosses", text: `The ${term} appears here and the ${term} appears again. The telos remains.` },
    })
  ).json();
  const block = doc.blocks[0];
  const start = block.text.indexOf("idiomatum");
  const saved = await request.post("/api/collections/feedback", {
    data: {
      doc_id: doc.id,
      anchor: { version: doc.version, block_id: block.id, start, end: start + 9, quote: "idiomatum" },
      retained: true,
      note: "old member-word note",
    },
  });
  expect(saved.ok()).toBe(true);
  await request.patch("/api/profile", { data: { density: 0, repeat: false } });
  const dismissWrites = [];
  page.on("request", req => {
    if (req.method() === "POST" && req.url().endsWith("/api/collections/usage-feedback")) dismissWrites.push(req);
  });

  await read(page, doc.id);
  const latin = page.locator('#article [data-target="phrase:communicatio idiomatum"]');
  await expect.poll(() => visibleGlossCount(page, term)).toBe(2);
  await expect(page.getByText("old member-word note")).toHaveCount(0);
  await latin.first().hover();
  await expect(page.locator("[data-gloss-dismiss]")).toBeHidden();
  await latin.first().locator(".gloss").click({ modifiers: ["Alt"] });
  const card = page.locator('.annotation-pop[data-annotation-source="curated-term"]');
  await expect(card.locator(".meaning")).toHaveText("属性相通");
  await expect(card.locator("[data-verdict], [data-usage-action], [data-retained]")).toHaveCount(0);
  await expect(card.locator("[data-collection-word]")).toBeVisible();
  await card.getByRole("button", { name: "关闭注释", exact: true }).click();
  await page.locator('#article [data-target="telos"] .gloss').click({ modifiers: ["Alt"] });
  await expect(card.locator(".meaning")).toHaveText("终局 / 目的");
  expect(dismissWrites).toHaveLength(0);
});

test("hover badge dismisses in normal and reflow DOM, keeps phrases independent, and clicks on word or gloss open card", async ({
  page,
  request,
}) => {
  const doc1 = await (
    await request.post("/api/documents", {
      data: {
        title: "Quick Dismiss Normal & Reflow 1",
        text: "We sat in a small warm room by the old door and had to break the ice, while the ice was ubiquitous and stayed ubiquitous all day long in the quiet house with our friends and family.",
      },
    })
  ).json();
  const doc2 = await (
    await request.post("/api/documents", {
      data: {
        title: "Quick Dismiss Cross-Book 2",
        text: "In a quiet room by the door, ubiquitous ice sat on the table and we tried to break the ice again with our good friends all day long.",
      },
    })
  ).json();
  page.__resetTasks.push(() => resetWords(request, doc1, ["ice", "ubiquitous"]));
  await resetWords(request, doc1, ["ice", "ubiquitous"]);

  await read(page, doc1.id);

  // 1. Resting state DOM has zero permanent × controls inside #article and floating badge is hidden.
  await expect(page.locator("#article [data-gloss-dismiss]")).toHaveCount(0);
  const badge = page.locator("[data-gloss-dismiss]");
  await expect(badge).toBeHidden();

  // 2. Clicking English word body opens word card as usual.
  const firstIce = page.locator('#article [data-target="ice"]').first();
  await expect(firstIce).toBeVisible();
  await firstIce.locator(".source-unit").first().click();
  await expect(page.locator(".annotation-pop h3")).toHaveText("ice");
  await page.getByRole("button", { name: "关闭注释", exact: true }).click();
  await expect(page.locator(".annotation-pop")).toHaveCount(0);

  // 3. Clicking .gloss body (not ×) also opens word card as usual.
  await firstIce.locator(".gloss").click();
  await expect(page.locator(".annotation-pop h3")).toHaveText("ice");
  await page.getByRole("button", { name: "关闭注释", exact: true }).click();
  await expect(page.locator(".annotation-pop")).toHaveCount(0);

  // 4. Hovering word+gloss shows the floating × badge with 26px hit target; clicking × dismisses cross-occurrence & cross-book while phrase stays independent.
  await firstIce.hover();
  await expect(badge).toBeVisible();
  const box = await badge.boundingBox();
  expect(box.width).toBeCloseTo(26, 0);
  expect(box.height).toBeCloseTo(26, 0);

  const feedbackReq = page.waitForRequest((req) =>
    req.url().endsWith("/api/collections/usage-feedback") && req.method() === "POST",
  );
  await badge.click();
  const req = await feedbackReq;
  expect(req.postDataJSON().scope_id).toBe("default");
  expect(req.postDataJSON().action).toBe("known");

  await expect.poll(() => visibleGlossCount(page, "ice")).toBe(0);
  await expect.poll(() => visibleGlossCount(page, "break the ice")).toBe(1);
  await expect(page.locator("#toast")).toContainText("已标为认识");

  // 5. Reflow DOM check: after the first word dismiss, remaining glosses on the page are rendered as reflow sibling pieces.
  await expect
    .poll(() =>
      page.locator("#article .page-leaf .gloss.reflow-inline-piece.reflow-note-piece[data-annotation]").count(),
    )
    .toBeGreaterThan(0);

  // Hovering a reflow sibling .gloss (ubiquitous) reveals the floating × badge and clicking × dismisses both occurrences.
  const reflowUbiq = page
    .locator('#article .page-leaf [data-target="ubiquitous"]')
    .first();
  await expect(reflowUbiq).toBeVisible();
  const ubiqIndex = await reflowUbiq.getAttribute("data-annotation");
  const reflowUbiqGloss = page
    .locator(`#article .page-leaf .gloss.reflow-inline-piece.reflow-note-piece[data-annotation="${ubiqIndex}"]`)
    .first();
  await reflowUbiqGloss.hover();
  await expect(badge).toBeVisible();
  await badge.click();

  await expect.poll(() => visibleGlossCount(page, "ubiquitous")).toBe(0);
  await expect.poll(() => visibleGlossCount(page, "break the ice")).toBe(1);

  // Cross-book verification on doc2: ice and ubiquitous are suppressed, break the ice remains.
  await read(page, doc2.id);
  await expect.poll(() => visibleGlossCount(page, "ice")).toBe(0);
  await expect.poll(() => visibleGlossCount(page, "ubiquitous")).toBe(0);
  await expect.poll(() => visibleGlossCount(page, "break the ice")).toBe(1);
});

test("a dismissed gloss keeps its word still and refills the trailing gap even on a spread with list items (#164)", async ({
  page,
  request,
}) => {
  await request.patch("/api/profile", { data: { density: 0, vocab_size: 8000 } });
  const text = [
    "The ubiquitous tool stayed on the table in the quiet room.",
    "- Keep the ephemeral windows open\n- Check the lamps",
    ...Array(30).fill(
      "We sat in the quiet room and read the book by the old table. When the sun went down, we walked home together.",
    ),
  ].join("\n\n");
  const imported = await request.post("/api/import", {
    multipart: {
      file: {
        name: "Reserved gloss.md",
        mimeType: "text/markdown",
        buffer: Buffer.from(text),
      },
    },
  });
  await expect(imported).toBeOK();
  const {
    chapters: [{ doc_id }],
  } = await imported.json();
  const doc = await (await request.get(`/api/documents/${doc_id}`)).json();
  page.__resetTasks.push(() => resetWords(request, doc, ["ubiquitous", "ephemeral"]));
  await read(page, doc_id);
  expect(await pageCount(page)).toBeGreaterThan(1);
  await expect(page.locator("#article .list-block").first()).toBeVisible();

  const word = page.locator('#article [data-word="ubiquitous"]');
  const listWord = page.locator('#article [data-word="ephemeral"]');
  const geometry = (loc) =>
    loc.evaluate((node) => {
      const { sourceBlock, sourceEnd } = node.dataset;
      const next = document.querySelector(
        `#article [data-source-block="${sourceBlock}"][data-source-start="${+sourceEnd + 1}"][data-word]`,
      );
      const here = node.getBoundingClientRect(), there = next.getBoundingClientRect();
      return {
        x: here.x,
        y: here.y,
        gap: Math.abs(here.top - there.top) < 6 ? there.left - here.right : Infinity,
      };
    });
  await expect.poll(() => visibleGlossCount(page, "ubiquitous")).toBe(0);
  const normal = await geometry(word);
  expect(normal.gap).toBeLessThan(10);
  const normalList = await geometry(listWord);
  expect(normalList.gap).toBeLessThan(10);

  for (const [block, target, note] of [
    [doc.blocks[0], "ubiquitous", "无所不在的"],
    [doc.blocks[1], "ephemeral", "短暂的"],
  ]) {
    const start = block.text.indexOf(target);
    const seeded = await request.post("/api/collections/usage-feedback", {
      data: {
        doc_id,
        anchor: {
          version: doc.version,
          block_id: block.id,
          start,
          end: start + target.length,
          quote: target,
        },
        action: "need",
        scope_id: "default",
        note,
      },
    });
    await expect(seeded).toBeOK();
  }
  await page.reload();
  await expect.poll(() => visibleGlossCount(page, "ubiquitous")).toBe(1);
  await expect.poll(() => visibleGlossCount(page, "ephemeral")).toBe(1);
  const annotated = await geometry(word);

  // Dismiss first gloss (in paragraph before list-block): stays pinned and refills gap immediately.
  await word.hover();
  await page.locator("[data-gloss-dismiss]").click();
  await expect.poll(() => visibleGlossCount(page, "ubiquitous")).toBe(0);
  const dismissed = await geometry(word);
  expect(Math.abs(dismissed.x - annotated.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(dismissed.y - annotated.y)).toBeLessThanOrEqual(2);
  expect(dismissed.gap).toBeLessThanOrEqual(normal.gap + 2);

  // Dismiss second gloss (inside the list-block on the same spread): also refills gap immediately.
  const annotatedList = await geometry(listWord);
  await listWord.hover();
  await page.locator("[data-gloss-dismiss]").click();
  await expect.poll(() => visibleGlossCount(page, "ephemeral")).toBe(0);
  const dismissedList = await geometry(listWord);
  expect(Math.abs(dismissedList.x - annotatedList.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(dismissedList.y - annotatedList.y)).toBeLessThanOrEqual(2);
  expect(dismissedList.gap).toBeLessThanOrEqual(normalList.gap + 2);

  await goPage(page, 1);
  await expect(word).toHaveCount(0);
  await goPage(page, 0);
  const returned = await geometry(word);
  expect(returned.gap).toBeLessThanOrEqual(normal.gap + 2);
  await expect(page.locator("#article .annotation-gloss-space")).toHaveCount(0);
  await word.click();
  const need = page.locator('[data-usage-action="need"]');
  await expect(need).toBeEnabled();
  await need.click();
  await expect.poll(() => visibleGlossCount(page, "ubiquitous")).toBe(1);
});

test("Option+click dismisses annotated gloss, opens word card for unannotated word, and respects reduced motion", async ({
  page,
  request,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const doc = await (
    await request.post("/api/documents", {
      data: {
        title: "Option Click & Reduced Motion",
        text: "The ubiquitous tool was ubiquitous in the small quiet room while we sat by the old table and read a book all day long.",
      },
    })
  ).json();
  page.__resetTasks.push(() => resetWords(request, doc, ["ubiquitous"]));

  await read(page, doc.id);
  await expect.poll(() => visibleGlossCount(page, "ubiquitous")).toBe(2);

  // The first click of a double-click must not queue a cross-book declaration.
  const annotated = page
    .locator('#article [data-target="ubiquitous"] .source-unit')
    .first();
  const feedbackRequests = [];
  page.on("request", (req) => {
    if (req.url().endsWith("/api/collections/usage-feedback") && req.method() === "POST")
      feedbackRequests.push(req.postDataJSON());
  });
  await page.clock.install();
  await annotated.dblclick({ modifiers: ["Alt"] });
  await page.clock.runFor(600);
  expect(feedbackRequests).toEqual([]);
  await expect.poll(() => visibleGlossCount(page, "ubiquitous")).toBe(2);
  await page.evaluate(() => getSelection().removeAllRanges());

  // Option+click on plain unannotated word ("room" or "the") opens word card as usual without dismissing.
  const plainWord = page.locator('#article [data-word="the"]').first();
  await plainWord.click({ modifiers: ["Alt"] });
  await expect(page.locator(".annotation-pop h3")).toHaveText("the");
  await page.getByRole("button", { name: "关闭注释", exact: true }).click();
  await expect.poll(() => visibleGlossCount(page, "ubiquitous")).toBe(2);

  // Option+click on annotated word/gloss dismisses without spawning dust canvas under reduced-motion.
  const dustSeen = await page.evaluate(() => {
    window.__dustSeen = false;
    const observer = new MutationObserver(() => {
      if (document.querySelector(".gloss-dust-canvas")) window.__dustSeen = true;
    });
    observer.observe(document.body, { childList: true });
    return true;
  });
  expect(dustSeen).toBe(true);

  await page.locator('#article [data-target="ubiquitous"]').first().click({ modifiers: ["Alt"] });
  await page.clock.runFor(600);
  await expect(page.locator(".annotation-pop")).toHaveCount(0);
  await expect.poll(() => visibleGlossCount(page, "ubiquitous")).toBe(0);
  expect(await page.evaluate(() => window.__dustSeen)).toBe(false);
});

test("saved quick dismiss reports a failed page refresh and still offers undo", async ({
  page,
  request,
}) => {
  const doc = await (
    await request.post("/api/documents", {
      data: {
        title: "Quick Dismiss Refresh Failure",
        text: "The ubiquitous tool was ubiquitous in the small quiet room.",
      },
    })
  ).json();
  page.__resetTasks.push(() => resetWords(request, doc, ["ubiquitous"]));
  await read(page, doc.id);
  const annotated = page.locator('#article [data-target="ubiquitous"]').first();
  await annotated.hover();

  let releaseRefresh;
  const refreshGate = new Promise((resolve) => { releaseRefresh = resolve; });
  const refreshUrl = `**/api/documents/${doc.id}?compact=true`;
  const refreshing = page.waitForRequest(refreshUrl);
  await page.route(refreshUrl, async (route) => {
    await refreshGate;
    await route.fulfill({ status: 503, json: { detail: "Test refresh failure" } });
  }, { times: 1 });
  try {
    await page.locator("[data-gloss-dismiss]").click();
    await refreshing;
    await expect(page.locator("#toast")).toBeHidden();
  } finally {
    releaseRefresh();
  }
  const toast = page.locator("#toast");
  await expect(toast).toContainText("已保存，当前页未更新");
  await expect(toast).toHaveAttribute("data-toast-kind", "error");
  await toast.getByRole("button", { name: "撤销", exact: true }).click();
  await expect.poll(() => visibleGlossCount(page, "ubiquitous")).toBe(2);
});

test("dismissing retained annotation with adopted AI explanation clears gloss, preserves adopted explanation, and undo restores retained state", async ({
  page,
  request,
}) => {
  await request.put("/api/ai/config", {
    data: {
      text: {
        enabled: true,
        base_url: provider + "/v1",
        model: "e2e-model",
        api_key: "e2e-no-secret",
      },
    },
  });
  await request.patch("/api/profile", {
    data: { density: 0, vocab_size: 8000, l1_enabled: false, repeat: false },
  });
  const doc = await (
    await request.post("/api/documents", {
      data: {
        title: "Retained & Adopted Quick Dismiss",
        text: "The reasoning did not carry conviction, since knowledge is acquired in relations.",
      },
    })
  ).json();
  page.__resetTasks.push(() => resetWords(request, doc, ["conviction"]));

  await read(page, doc.id);
  const word = page.locator('#article [data-word="conviction"]').first();
  await word.click();
  await expect(page.locator(".annotation-pop [data-retained]")).toBeEnabled();
  await page.locator(".annotation-pop [data-retained]").click();
  await expect(page.locator(".annotation-pop [data-retained]")).toHaveAttribute("aria-pressed", "true");

  // Generate & adopt AI context explanation.
  await page.getByRole("button", { name: "解释这里的意思", exact: true }).click();
  await expect(page.locator(".context-result")).toContainText("令人信服");
  await page.getByRole("button", { name: "用于此处释义", exact: true }).click();
  await expect(page.locator(".collections-current-meaning")).toContainText("令人信服");
  await page.getByRole("button", { name: "关闭注释", exact: true }).click();
  await expect.poll(() => visibleGlossCount(page, "conviction")).toBe(1);

  // Hover & click × on the retained gloss -> uniformly dismissed.
  const annotated = page.locator('#article [data-target="conviction"]').first();
  await annotated.hover();
  const badge = page.locator("[data-gloss-dismiss]");
  await expect(badge).toBeVisible();
  await badge.click();
  await expect(page.locator("#toast")).toContainText("已标为认识");
  await expect.poll(() => visibleGlossCount(page, "conviction")).toBe(0);

  // Click Undo in toast -> precisely restores retained state!
  await page.locator("#toast").getByRole("button", { name: "撤销", exact: true }).click();
  await expect.poll(() => visibleGlossCount(page, "conviction")).toBe(1);

  await page.locator('#article [data-target="conviction"]').first().click();
  await expect(page.locator(".annotation-pop [data-retained]")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".collections-current-meaning")).toContainText("令人信服");
  await page.getByRole("button", { name: "关闭注释", exact: true }).click();

  // Dismiss again and verify adopted AI explanation is still preserved in word card!
  await page.locator('#article [data-target="conviction"]').first().hover();
  await expect(badge).toBeVisible();
  await badge.click();
  await expect.poll(() => visibleGlossCount(page, "conviction")).toBe(0);

  await page.locator('#article [data-word="conviction"]').first().click();
  await expect(page.locator(".collections-current-meaning")).toContainText("令人信服");
  await expect(page.locator(".annotation-pop [data-retained]")).toHaveAttribute("aria-pressed", "false");
});

test("toast timing, hover pause, override, mute daily but keep errors, and synced More/Settings toggles", async ({
  page,
  request,
}) => {
  const doc = await (
    await request.post("/api/documents", {
      data: {
        title: "Toast Preferences",
        text: "A ubiquitous principle guides every resilient reader.",
      },
    })
  ).json();

  await page.clock.install();
  await read(page, doc.id);
  await page.clock.pauseAt(Date.now());
  const toastEl = page.locator("#toast");

  // 1. Normal toast stays 2000ms; new toast overrides old immediately; hover pauses countdown & leave resumes remaining time.
  await page.evaluate(async () => {
    const core = await import("/static/core.js");
    core.toast("第一条提示");
  });
  await expect(toastEl).toBeVisible();
  await expect(toastEl).toContainText("第一条提示");

  await page.evaluate(async () => {
    const core = await import("/static/core.js");
    core.toast("第二条覆盖提示");
  });
  await expect(toastEl).toContainText("第二条覆盖提示");
  await expect(toastEl).not.toContainText("第一条提示");

  // Advance 800ms, hover to pause, advance 5000ms (still visible), leave -> finishes remaining ~1200ms.
  await page.clock.runFor(800);
  await expect(toastEl).toBeVisible();
  await toastEl.hover();
  await page.clock.runFor(5000);
  await expect(toastEl).toBeVisible();
  await page.mouse.move(10, 10);
  await page.clock.runFor(1000);
  await expect(toastEl).toBeVisible();
  await page.clock.runFor(300);
  await expect(toastEl).toBeHidden();

  // 2. Action toast stays 3500ms.
  await page.evaluate(async () => {
    const core = await import("/static/core.js");
    core.toast("带撤销提示", { label: "撤销", run: async () => {} });
  });
  await expect(toastEl).toBeVisible();
  await page.clock.runFor(3300);
  await expect(toastEl).toBeVisible();
  await page.clock.runFor(300);
  await expect(toastEl).toBeHidden();

  // 3. Clicking 「不再提示」 mutes daily toasts, forces ~2.4s confirmation, but error toasts still show!
  await page.evaluate(async () => {
    const core = await import("/static/core.js");
    core.toast("日常操作成功");
  });
  await expect(toastEl).toBeVisible();
  await toastEl.getByRole("button", { name: "不再提示", exact: true }).click();
  await expect(toastEl).toContainText("更多");
  await expect(toastEl).toContainText("设置");
  await page.clock.runFor(2200);
  await expect(toastEl).toBeVisible();
  await page.clock.runFor(300);
  await expect(toastEl).toBeHidden();

  // Daily toast is now muted.
  await page.mouse.move(10, 10);
  await page.evaluate(async () => {
    const core = await import("/static/core.js");
    core.toast("静音后的日常提示");
  });
  await page.clock.runFor(200);
  await expect(toastEl).toBeHidden();

  // Error toast is NOT muted and has no 「不再提示」 button.
  await page.evaluate(async () => {
    const core = await import("/static/core.js");
    core.toast("保存失败：网络异常", { error: true });
  });
  await expect(toastEl).toBeVisible();
  await expect(toastEl).toContainText("保存失败：网络异常");
  await expect(toastEl.getByRole("button", { name: "不再提示", exact: true })).toHaveCount(0);
  await page.clock.runFor(2100);
  await expect(toastEl).toBeHidden();

  // 4. Re-enable via reader 「更多」 panel, verify synced in Settings page, toggle off & back on in Settings.
  await page.clock.resume();
  await tools(page, "more");
  const moreToggle = page.locator("#more-toast-enabled");
  await expect(moreToggle).not.toBeChecked();
  await moreToggle.check();
  await expect(moreToggle).toBeChecked();

  await page.goto("/#/profile");
  const settingsToggle = page.locator("#toast-enabled");
  await expect(settingsToggle).toBeChecked();
  await settingsToggle.uncheck();
  await expect(settingsToggle).not.toBeChecked();

  // Confirm muted again, then re-enable from Settings page and confirm daily toast shows again.
  await page.evaluate(async () => {
    const core = await import("/static/core.js");
    core.toast("再次静音测试");
  });
  await page.waitForTimeout(150);
  await expect(toastEl).toBeHidden();

  await settingsToggle.check();
  await page.evaluate(async () => {
    const core = await import("/static/core.js");
    core.toast("重新开启后的日常提示");
  });
  await expect(toastEl).toBeVisible();
  await expect(toastEl).toContainText("重新开启后的日常提示");
});

test("when collections plugin is disabled, floating × is absent and Option+click falls back to word card", async ({
  page,
  request,
}) => {
  await request.patch("/api/plugins/collections", { data: { enabled: false } });
  const doc = await (
    await request.post("/api/documents", {
      data: {
        title: "Collections Disabled Fallback",
        text: "The ubiquitous tool was ubiquitous in the small quiet room while we sat by the old table and read a book all day long.",
      },
    })
  ).json();

  await read(page, doc.id);
  const annotated = page.locator('#article [data-target="ubiquitous"]').first();
  await expect(annotated).toBeVisible();
  await annotated.hover();
  await expect(page.locator("[data-gloss-dismiss]")).toHaveCount(0);

  // Option+click falls back to opening the word card without dismissing.
  await annotated.click({ modifiers: ["Alt"] });
  await expect(page.locator(".annotation-pop h3")).toHaveText("ubiquitous");
  await expect.poll(() => visibleGlossCount(page, "ubiquitous")).toBe(2);
});

test("dismissing multiple words sequentially leaves no dotted underline on either dismissed word", async ({
  page,
  request,
}) => {
  await request.patch("/api/profile", {
    data: { density: 0, vocab_size: 8000, l1_enabled: false, repeat: false },
  });
  const doc = await (
    await request.post("/api/documents", {
      data: {
        title: "No Underline After Dismiss",
        text: "The ubiquitous idea and a resilient method and an eloquent speaker shaped the whole debate.",
      },
    })
  ).json();
  page.__resetTasks.push(() => resetWords(request, doc, ["ubiquitous", "resilient", "eloquent"]));

  await read(page, doc.id);
  for (const target of ["ubiquitous", "resilient", "eloquent"]) {
    await page.locator(`#article [data-word="${target}"]`).first().click();
    await page.getByRole("button", { name: "需注释：后续该词或短语继续显示", exact: true }).click();
    await page.getByRole("button", { name: "关闭注释", exact: true }).click();
  }
  await expect.poll(() => visibleGlossCount(page, "ubiquitous")).toBe(1);
  await expect.poll(() => visibleGlossCount(page, "resilient")).toBe(1);
  await expect.poll(() => visibleGlossCount(page, "eloquent")).toBe(1);

  const underlineVisible = (word) =>
    page.locator(`#article [data-word="${word}"]`).first().evaluate((el) => {
      const checkNode = (node) => {
        if (!node) return false;
        const css = getComputedStyle(node);
        const decoLine = css.textDecorationLine || "";
        const decoColor = css.textDecorationColor || "";
        const hasTextUnderline =
          decoLine.includes("underline") &&
          decoColor !== "rgba(0, 0, 0, 0)" &&
          decoColor !== "transparent";
        const borderWidth = parseFloat(css.borderBottomWidth) || 0;
        const borderColor = css.borderBottomColor || "";
        const hasBorderUnderline =
          borderWidth > 0 &&
          css.borderBottomStyle !== "none" &&
          borderColor !== "rgba(0, 0, 0, 0)" &&
          borderColor !== "transparent";
        return hasTextUnderline || hasBorderUnderline;
      };
      return {
        hasReflowClass:
          el.classList.contains("reflow-annotated") ||
          el.classList.contains("reflow-target-annotated"),
        hasUnderline:
          checkNode(el) || checkNode(el.closest(".annotation, .annotation-slot")),
      };
    });

  // Dismiss first word ("resilient"), then second word ("eloquent") in the reflowed spread.
  for (const target of ["resilient", "eloquent"]) {
    await page.locator(`#article [data-target="${target}"]`).first().hover();
    const badge = page.locator("[data-gloss-dismiss]");
    await expect(badge).toBeVisible();
    await badge.click();
    await expect.poll(() => visibleGlossCount(page, target)).toBe(0);
  }

  await expect.poll(() => underlineVisible("resilient")).toEqual({
    hasReflowClass: false,
    hasUnderline: false,
  });
  await expect.poll(() => underlineVisible("eloquent")).toEqual({
    hasReflowClass: false,
    hasUnderline: false,
  });
  // Remaining annotated word ("ubiquitous") keeps its dotted underline.
  await expect.poll(() => underlineVisible("ubiquitous")).toEqual({
    hasReflowClass: true,
    hasUnderline: true,
  });
});

test("dismissing a wrapped inline-block word annotation keeps the word pinned and refills the next word beside it", async ({
  page,
  request,
}) => {
  const paragraph =
    "In our quiet morning study, it is, of course, a deeply fascinating and enriching thing to do. It is the common witness of scholars across centuries that patient inquiry rewards every careful reader with unexpected clarity and joy.";
  const filler =
    "The reader turns the page slowly and follows each sentence across the quiet spread with steady attention and clear light.";
  const created = await request.post("/api/documents", {
    data: {
      title: "Wrapped inline-block gloss dismiss",
      text: [paragraph, filler, filler].join("\n\n"),
    },
  });
  expect(created.ok()).toBeTruthy();
  const doc = await created.json();
  await resetWords(request, doc, ["enriching"]);
  page.__resetTasks.push(() => resetWords(request, doc, ["enriching"]));

  await page.setViewportSize({ width: 1440, height: 1000 });
  await read(page, doc.id);
  await expect.poll(() => visibleGlossCount(page, "enriching")).toBe(1);

  const measure = () =>
    page.evaluate(() => {
      const prev = document.querySelector('#article [data-word="and"]')?.getBoundingClientRect();
      const word = document.querySelector('#article [data-word="enriching"]')?.getBoundingClientRect();
      const next = document.querySelector('#article [data-word="thing"]')?.getBoundingClientRect();
      return {
        prev: prev ? { x: prev.x, y: prev.y, top: prev.top } : null,
        word: word ? { x: word.x, y: word.y, top: word.top, right: word.right } : null,
        next: next ? { x: next.x, y: next.y, top: next.top, left: next.left } : null,
      };
    });

  const before = await measure();
  expect(before.word.top - before.prev.top).toBeGreaterThan(8);

  await page.locator('#article [data-target="enriching"]').first().hover();
  const badge = page.locator("[data-gloss-dismiss]");
  await expect(badge).toBeVisible();
  await badge.click();
  await expect.poll(() => visibleGlossCount(page, "enriching")).toBe(0);
  await expect(page.locator("#article")).not.toHaveAttribute("data-reflow-phase", /preparing|playing/);

  const after = await measure();
  expect(Math.abs(after.word.x - before.word.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(after.word.y - before.word.y)).toBeLessThanOrEqual(2);
  expect(Math.abs(after.next.top - after.word.top)).toBeLessThanOrEqual(4);
  expect(after.next.left - after.word.right).toBeGreaterThanOrEqual(0);
  expect(after.next.left - after.word.right).toBeLessThanOrEqual(12);
});
