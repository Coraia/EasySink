import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { enableAll, tools } from "./reader-helpers.js";

const CHAPTERS = 4;
const EPUB = `
import io, sys, zipfile
rare = "serendipity perspicacity mellifluous ebullient ubiquitous archipelago lanterns quixotic ephemeral labyrinth".split()
common = "the river kept moving and everyone walked home before dark because the old road was long and quiet that night".split()
def sentence(c, p, s):
    n = 7 + (c * 5 + p * 3 + s * 7) % 11
    words = [common[(c + p * 2 + s * 5 + i) % len(common)] for i in range(n)]
    words[n // 2] = rare[(c + p + s) % len(rare)]
    return (" ".join(words) + ".").capitalize()
out = io.BytesIO()
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    ids = range(${CHAPTERS})
    z.writestr("mimetype", "application/epub+zip")
    z.writestr("META-INF/container.xml", '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>')
    z.writestr("book.opf", "<package><metadata><title>Chapter boundary</title></metadata><manifest>"
        + "".join(f'<item id="c{i}" href="c{i}.xhtml"/>' for i in ids) + "</manifest><spine>"
        + "".join(f'<itemref idref="c{i}"/>' for i in ids) + "</spine></package>")
    for c in ids:
        z.writestr(f"c{c}.xhtml", f"<html><body><h1>Chapter {c + 1}</h1>" + "".join(
            "<p>" + " ".join(sentence(c, p, s) for s in range(3 + (c + p) % 4)) + "</p>" for p in range(200)) + "</body></html>")
sys.stdout.buffer.write(out.getvalue())
`;
const buffer = execFileSync("python3", ["-c", EPUB], { maxBuffer: 1e8 });

let context, page, cdp, errors, profile, ids;

test.beforeEach(async ({ browser, request }) => {
  await enableAll(request);
  const { repeat, density, guides_v2_completed } = await (await request.get("/api/profile")).json();
  profile = { repeat, density, guides_v2_completed };
  await expect(
    await request.patch("/api/profile", { data: { repeat: true, density: 8, guides_v2_completed: true } }),
  ).toBeOK();
  const imported = await request.post("/api/import", {
    multipart: { file: { name: "boundary.epub", mimeType: "application/epub+zip", buffer } },
  });
  await expect(imported).toBeOK();
  ids = (await imported.json()).chapters.map((chapter) => chapter.doc_id);
  context = await browser.newContext({
    viewport: { width: 393, height: 852 },
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: true,
  });
  page = await context.newPage();
  errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.toasts = [];
    new MutationObserver(() => {
      const toast = document.querySelector("#toast");
      const text = toast && !toast.hidden && toast.querySelector(".toast-message")?.textContent;
      if (text && text !== window.toasts.at(-1)) window.toasts.push(text);
    }).observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
  });
  cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
});

test.afterEach(async ({ request }) => {
  await context.close();
  await expect(await request.patch("/api/profile", { data: profile })).toBeOK();
  expect(errors).toEqual([]);
});

const reader = () => page.locator(".reader");
const inPages = (fn, arg) =>
  page.evaluate(
    ([source, arg]) => {
      const pages = document.querySelector(".reader").__curlRendererTest.pages;
      return (0, eval)(`(${source})`)(pages, arg);
    },
    [fn.toString(), arg],
  );
const toasts = () => page.evaluate(() => window.toasts);
async function settled() {
  await expect(reader()).toHaveAttribute("data-ready", "true");
  await expect(reader()).toHaveAttribute("data-pagination-ready", "true", { timeout: 15000 });
  await expect(reader()).not.toHaveAttribute("data-page-turning", "true");
}
// Open a chapter at a page counted from its end (negative) or its start.
async function open(id, at = 0) {
  await page.goto("/?readingPerf=1#/");
  await page.evaluate((id) => localStorage.setItem(`wr2:jump:${id}`, JSON.stringify({ ratio: 0 })), id);
  await page.goto(`/?readingPerf=1#/read/${id}`);
  await settled();
  if (at) {
    await inPages((pages, at) => pages.turn(at < 0 ? pages.pages.length + at : at), at);
    await settled();
  }
  await page.evaluate(() => (window.toasts = []));
}
const shown = () =>
  inPages((pages) => ({
    doc: pages.r.doc.id,
    parts: [...document.querySelectorAll("#article .page-leaf [data-block]")].map((node) => [
      node.dataset.block,
      +node.dataset.start,
      +node.dataset.end,
    ]),
    atEnd: (() => {
      const last = pages.r.doc.blocks.at(-1);
      return [...document.querySelectorAll("#article [data-block]")].some(
        (node) => node.dataset.block === last.id && +node.dataset.end === last.text.length,
      );
    })(),
  }));
async function cross(key, id, timeout = 8000) {
  const started = Date.now();
  await page.keyboard.press(key);
  await expect(reader()).toHaveAttribute("data-document-id", String(id), { timeout });
  return Date.now() - started;
}
// Requests for `pattern` wait until the returned function is called.
async function hold(pattern, ms) {
  await page.route(pattern, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await route.continue().catch(() => {});
  });
}
const article = (id) => new RegExp(`/api/documents/${id}\\?`);
const records = (id) => new RegExp(`/api/collections/state/${id}$`);

test("long chapters turn back and forth onto the same pages, even while still paginating", async () => {
  await open(ids[0], -1);
  const left = await shown();
  await cross("ArrowRight", ids[1]);
  // Leave again at once: the new chapter has far more pages to lay out.
  expect(await inPages((pages) => pages.complete)).toBe(false);
  const entered = await shown();
  expect(entered.parts[0][1]).toBe(0);
  await expect(reader()).not.toHaveAttribute("data-page-turning", "true");
  await cross("ArrowLeft", ids[0]);
  expect(await shown()).toEqual(left);
  await settled();
  expect(await shown()).toEqual(left);
  await cross("ArrowRight", ids[1]);
  expect(await shown()).toEqual(entered);
  await settled();
  expect(await shown()).toEqual(entered);
  expect(await toasts()).toEqual([]);
});

test("turning back into a chapter that was never prepared shows its real ending first", async () => {
  // Nothing about the previous chapter arrives until the turn asks for it.
  await hold(article(ids[1]), 1500);
  await open(ids[2]);
  await cross("ArrowLeft", ids[1]);
  const ending = await shown();
  expect(ending.atEnd).toBe(true);
  await settled();
  expect(await shown()).toEqual(ending);
  const { index, count } = await inPages((pages) => ({ index: pages.index, count: pages.pages.length }));
  expect(index).toBe(count - 1);
  await cross("ArrowRight", ids[2]);
  await cross("ArrowLeft", ids[1]);
  expect(await shown()).toEqual(ending);
  // The page before it joins without a gap or an overlap.
  await settled();
  await page.keyboard.press("ArrowLeft");
  await expect.poll(async () => (await shown()).parts.at(-1)[2]).not.toBe(ending.parts.at(-1)[2]);
  const before = (await shown()).parts.at(-1), first = ending.parts[0];
  if (before[0] === first[0]) expect(before[2]).toBe(first[1]);
  else expect(first[1]).toBe(0);
});

test("two-page spreads also return to the same spread in both directions", async () => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.addInitScript(() => localStorage.setItem("wr2:page-layout", JSON.stringify("double")));
  await open(ids[2]);
  await expect(reader()).toHaveAttribute("data-page-layout", "double");
  const opening = await shown();
  await inPages((pages) => {
    pages.r.ctx.invalidateReadingPrefetch();
    pages.clearRanges();
    void pages.adjacent(-1);
  });
  await expect(reader()).toHaveAttribute("data-document-id", String(ids[1]));
  const ending = await shown();
  expect(ending.atEnd).toBe(true);
  await settled();
  expect(await shown()).toEqual(ending);
  expect(await inPages((pages) => pages.index % 2)).toBe(0);
  await cross("ArrowRight", ids[2]);
  expect(await shown()).toEqual(opening);
  await cross("ArrowLeft", ids[1]);
  expect(await shown()).toEqual(ending);
});

test("a chapter continued after its first page is laid out exactly like one laid out at once", async () => {
  await open(ids[0], -1);
  await cross("ArrowRight", ids[1]);
  expect(await inPages((pages) => pages.complete)).toBe(false);
  await settled();
  const compare = (pages) => {
    const packet = Object.assign(Object.create(pages), { measure: pages.measure.cloneNode(false), viewStart: null });
    pages.measure.parentElement.append(packet.measure);
    const once = [...packet.buildPages()].filter(Boolean);
    packet.measure.remove();
    return { pages: once.length, same: JSON.stringify(once) === JSON.stringify(pages.pages) };
  };
  const forward = await inPages(compare);
  expect(forward.pages).toBeGreaterThan(40);
  expect(forward.same).toBe(true);
});

test("slow highlights do not hold the turn and appear afterwards", async ({ request }) => {
  const doc = await (await request.get(`/api/documents/${ids[1]}?compact=true`)).json();
  const block = doc.blocks.find((item) => item.type !== "heading"), quote = block.text.slice(0, 24);
  await expect(
    await request.post("/api/collections", {
      data: {
        doc_id: doc.id, kind: "excerpt",
        anchor: { version: doc.version, block_id: block.id, start: 0, end: 24, quote },
      },
    }),
  ).toBeOK();
  await hold(records(ids[1]), 2500);
  await open(ids[0], -3);
  await inPages((pages) => pages.clearRanges());
  await page.evaluate(() => (window.toasts = []));
  await inPages((pages) => pages.turn(pages.pages.length - 1));
  const elapsed = await cross("ArrowRight", ids[1]);
  expect(elapsed).toBeLessThan(2000);
  expect(await inPages((pages) => pages.r.collectionsController.loaded)).toBe(false);
  const before = await shown();
  await expect.poll(() => inPages((pages) => pages.r.collectionsController.loaded)).toBe(true);
  expect(await inPages((pages) => pages.r.collectionsController.state.items.length)).toBe(1);
  expect((await shown()).parts[0]).toEqual(before.parts[0]);
  expect(await toasts()).toEqual([]);
});

test("a slow chapter is waited for, also when its preparation is replaced meanwhile", async () => {
  await hold(article(ids[1]), 2500);
  await open(ids[0], -1);
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(600);
  await page.evaluate(() => {
    const pages = document.querySelector(".reader").__curlRendererTest.pages;
    pages.r.ctx.invalidateReadingPrefetch();
    pages.clearRanges();
  });
  await expect(reader()).toHaveAttribute("data-document-id", String(ids[1]), { timeout: 8000 });
  expect((await shown()).parts[0][1]).toBe(0);
  expect((await toasts()).filter((text) => !text.startsWith("正在打开"))).toEqual([]);
});

test("a chapter that really fails says so, keeps the page, and can be retried", async () => {
  let fail = true;
  await page.route(article(ids[1]), (route) =>
    fail ? route.fulfill({ status: 500, json: { detail: "disk on fire" } }) : route.continue());
  await open(ids[0], -1);
  const left = await shown();
  await page.keyboard.press("ArrowRight");
  await expect.poll(toasts).toEqual(["相邻页面未能加载，当前页面已保留；再次翻页可重试。"]);
  expect(await shown()).toEqual(left);
  fail = false;
  await cross("ArrowRight", ids[1]);
});

test("every turn counts right after a gloss is closed", async () => {
  await open(ids[0], -3);
  const seen = [await shown()];
  await inPages((pages) => {
    const gloss = document.querySelector("#article [data-annotation]");
    return pages.r.dismissAnnotationNow(+gloss.dataset.annotation);
  });
  for (let turn = 0; turn < 5; turn++) {
    const started = await inPages((pages) => {
      const session = pages.beginTurn(1, 400, false, { allowOpenCard: true });
      session?.release(true, "touch-swipe");
      return Boolean(session);
    });
    expect(started, `turn ${turn + 1} starts`).toBe(true);
    await expect(reader()).not.toHaveAttribute("data-page-turning", "true");
    seen.push(await shown());
  }
  const starts = seen.map(({ doc, parts }) => `${doc}:${parts[0][0]}:${parts[0][1]}`);
  expect(new Set(starts).size).toBe(6);
  expect(seen.at(-1).doc).toBe(ids[1]);
  await settled();
  expect(await inPages((pages) => pages.index)).toBe(2);
  expect((await toasts()).filter((text) => /未|没|暂/.test(text))).toEqual([]);
});

test.describe("while the rest of the new chapter is still being laid out", () => {
  test.beforeEach(async () => {
    await open(ids[0], -1);
    await cross("ArrowRight", ids[1]);
    expect(await inPages((pages) => pages.complete)).toBe(false);
  });

  test("quick turns are followed one by one", async () => {
    for (let turn = 0; turn < 4; turn++) await page.keyboard.press("ArrowRight");
    await expect.poll(() => inPages((pages) => pages.index)).toBe(4);
    await settled();
    expect(await inPages((pages) => pages.index)).toBe(4);
    expect(await toasts()).toEqual([]);
  });

  test("a turn past the laid-out pages waits for the page instead of being dropped", async () => {
    const started = await inPages((pages) => {
      pages.commitPage(pages.pages.length - 1);
      const from = pages.index, session = pages.beginTurn(1, 400, true);
      const waiting = Boolean(pages.preview?.awaiting);
      session?.release(true, "touch-swipe");
      return { from, waiting };
    });
    expect(started.waiting).toBe(true);
    await expect.poll(() => inPages((pages) => pages.index)).toBe(started.from + 1);
  });

  test("the table of contents still opens another chapter", async () => {
    await tools(page, "outline");
    await page.locator("#tool-panel .toc-link").nth(3).click();
    await expect(reader()).toHaveAttribute("data-document-id", String(ids[3]));
    await settled();
  });

  test("changing the font size keeps the place", async () => {
    const before = await shown();
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--reading-size", "26px");
      const pages = document.querySelector(".reader").__curlRendererTest.pages;
      return pages.reflow(pages.position(), { reason: "size" });
    });
    await settled();
    expect((await shown()).parts[0].slice(0, 2)).toEqual(before.parts[0].slice(0, 2));
  });

  test("leaving at once reopens at the same place", async () => {
    await expect(reader()).toHaveAttribute("data-ready", "true");
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => inPages((pages) => pages.index)).toBe(1);
    await expect(reader()).not.toHaveAttribute("data-page-turning", "true");
    const left = await shown();
    await page.goto("/?readingPerf=1#/");
    await expect(reader()).toHaveCount(0);
    await page.goto(`/?readingPerf=1#/read/${ids[1]}`);
    await settled();
    expect((await shown()).parts[0].slice(0, 2)).toEqual(left.parts[0].slice(0, 2));
  });
});

test("feedback on a word also changes the next chapter's prepared glosses", async ({ request }) => {
  await open(ids[0], -1);
  // The neighbour is ready before the feedback, with the old glosses in it.
  await expect.poll(() => inPages((pages, id) => Boolean(pages.ranges.get(id)?.packet), ids[1])).toBe(true);
  const word = await inPages((pages) => {
    const gloss = document.querySelector("#article [data-annotation]");
    const { text } = pages.r.annotations[+gloss.dataset.annotation];
    return pages.r.dismissAnnotationNow(+gloss.dataset.annotation).then(() => text);
  });
  const glosses = (doc) => doc.blocks.flatMap((block) => block.fragments || [])
    .filter((part) => part.type !== "plain").map((part) => part.text.toLowerCase());
  const fresh = await (await request.get(`/api/documents/${ids[1]}?compact=true`)).json();
  expect(glosses(fresh)).not.toContain(word.toLowerCase());
  await cross("ArrowRight", ids[1]);
  expect(await inPages((pages) => pages.activeAnnotations.map((item) => item.text.toLowerCase()))).toEqual(glosses(fresh));
});
