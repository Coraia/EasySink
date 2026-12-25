import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { enableAll, tools } from "./reader-helpers.js";

const EPUB = `
import io, sys, zipfile
chapters, headings, paragraphs = map(int, sys.argv[1:4])
line = "the river kept moving and everyone walked home before dark because the old road was long and quiet that night".split()
def paragraph(c, p):
    return " ".join(" ".join(line[(c + p + s * 5 + i) % len(line)] for i in range(8 + (p + s * 3) % 9)).capitalize() + "." for s in range(3 + (c + p) % 4))
out = io.BytesIO()
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    ids = range(chapters)
    z.writestr("mimetype", "application/epub+zip")
    z.writestr("META-INF/container.xml", '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>')
    z.writestr("book.opf", f"<package><metadata><title>Contents {chapters}</title></metadata><manifest>"
        + "".join(f'<item id="c{i}" href="c{i}.xhtml"/>' for i in ids) + "</manifest><spine>"
        + "".join(f'<itemref idref="c{i}"/>' for i in ids) + "</spine></package>")
    for c in ids:
        body = "".join(f"<h2>Section {h + 1}</h2>" + "".join(f"<p>{paragraph(h, p)}</p>" for p in range(3 + h % 4)) for h in range(headings))
        count = paragraphs * 5 if 38 <= c <= 41 else paragraphs
        z.writestr(f"c{c}.xhtml", f"<html><body><h1>Chapter {c + 1}</h1>{body}" + "".join(f"<p>{paragraph(c, p)}</p>" for p in range(count)) + "</body></html>")
sys.stdout.buffer.write(out.getvalue())
`;
const epub = (...counts) => execFileSync("python3", ["-c", EPUB, ...counts.map(String)], { maxBuffer: 1e8 });
const MANY = epub(93, 0, 24), ONE = epub(1, 12, 4);

let context, page, errors, profile;

test.beforeEach(async ({ browser, request }) => {
  await enableAll(request);
  const { repeat, density, guides_v2_completed } = await (await request.get("/api/profile")).json();
  profile = { repeat, density, guides_v2_completed };
  await expect(await request.patch("/api/profile", { data: { guides_v2_completed: true } })).toBeOK();
  context = await browser.newContext({ viewport: { width: 393, height: 852 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true });
  page = await context.newPage();
  errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
});
test.afterEach(async ({ request }) => {
  await context.close();
  await expect(await request.patch("/api/profile", { data: profile })).toBeOK();
  expect(errors).toEqual([]);
});

async function importBook(request, name, buffer) {
  const response = await request.post("/api/import", { multipart: { file: { name, mimeType: "application/epub+zip", buffer } } });
  await expect(response).toBeOK();
  return (await response.json()).chapters.map((chapter) => chapter.doc_id);
}
const reader = () => page.locator(".reader");
const panel = () => page.locator("#tool-panel");
const inPages = (fn, arg) =>
  page.evaluate(
    ([source, arg]) => (0, eval)(`(${source})`)(document.querySelector(".reader").__curlRendererTest.pages, arg),
    [fn.toString(), arg],
  );
async function ready(id) {
  await expect(reader()).toHaveAttribute("data-document-id", String(id));
  await expect(reader()).toHaveAttribute("data-ready", "true");
  await expect(reader()).toHaveAttribute("data-pagination-ready", "true", { timeout: 15000 });
  await expect(reader()).not.toHaveAttribute("data-page-turning", "true");
}
async function open(id) {
  await page.goto("/?readingPerf=1#/");
  await expect(reader()).toHaveCount(0);
  await page.goto(`/?readingPerf=1#/read/${id}`);
  await ready(id);
}
const firstLine = () => page.locator("#article .page-leaf [data-block]").first();
const turn = (index) => inPages((pages, index) => pages.turn(index < 0 ? pages.pages.length + index : index), index);
async function atStart(id, title) {
  await ready(id);
  await expect.poll(() => inPages((pages) => pages.index)).toBe(0);
  await expect(firstLine()).toHaveText(title);
}
async function choose(index) {
  await tools(page, "outline");
  await panel().locator("[data-chapter]").nth(index).click();
}

test("the contents open at the current chapter with the close button in reach", async ({ request }) => {
  const ids = await importBook(request, "many.epub", MANY);
  for (const index of [0, 39, 92]) {
    await open(ids[index]);
    await tools(page, "outline");
    const current = panel().locator(".toc-link.active");
    await expect(current).toHaveText(`${index + 1}. Chapter ${index + 1}`);
    await expect(current).toHaveAttribute("aria-current", "true");
    await expect(current).toBeInViewport({ ratio: 1 });
    const [box, view, header] = await Promise.all(
      [current, panel(), panel().locator(".panel-header")].map((item) => item.boundingBox()),
    );
    expect(header.y).toBeGreaterThanOrEqual(view.y);
    expect(header.y).toBeLessThan(view.y + 4);
    expect(box.y).toBeGreaterThanOrEqual(header.y + header.height);
    if (index === 39) await panel().screenshot({ path: test.info().outputPath("contents.png") });
    if (index === 39) expect(Math.abs(box.y + box.height / 2 - (view.y + view.height / 2))).toBeLessThan(4);
    await panel().getByRole("button", { name: "关闭侧栏" }).click();
    await expect(panel()).toBeHidden();
  }
});

test("a chosen chapter always opens at its first page", async ({ request }) => {
  const ids = await importBook(request, "many.epub", MANY);
  await open(ids[41]);
  await choose(10);
  await atStart(ids[10], "Chapter 11");
  await expect(page.locator(".anchor-flash")).toHaveCount(0);

  await turn(3);
  await choose(41);
  await atStart(ids[41], "Chapter 42");
  await choose(10);
  await atStart(ids[10], "Chapter 11");

  // Turning back leaves chapter 41 at its last page.
  await open(ids[41]);
  await turn(0);
  await inPages((pages) => void pages.adjacent(-1));
  await ready(ids[40]);
  expect(await inPages((pages) => pages.index)).toBeGreaterThan(0);
  await choose(10);
  await atStart(ids[10], "Chapter 11");
  await choose(40);
  await atStart(ids[40], "Chapter 41");
  await expect
    .poll(async () => (await (await request.get(`/api/documents/${ids[40]}/progress`)).json()).scroll_ratio)
    .toBe(0);
  await open(ids[40]);
  await atStart(ids[40], "Chapter 41");
});

test("choosing the current chapter returns to its first page from anywhere", async ({ request }) => {
  const ids = await importBook(request, "many.epub", MANY);
  await open(ids[39]);
  for (const from of [2, -1]) {
    await turn(from);
    await choose(39);
    await expect(panel()).toBeHidden();
    await expect(reader()).toHaveAttribute("data-chrome", "closed");
    await atStart(ids[39], "Chapter 40");
  }

  await open(ids[38]);
  await turn(-1);
  const unfinished = await inPages(
    (pages, next) =>
      new Promise((resolve) => {
        pages.r.ctx.invalidateReadingPrefetch();
        pages.clearRanges();
        void pages.adjacent(1);
        const timer = setInterval(() => {
          const now = document.querySelector(".reader")?.__curlRendererTest?.pages;
          if (now?.r.doc.id !== next) return;
          clearInterval(timer);
          const partial = !now.complete;
          now.r.outline();
          document.querySelector("#tool-panel [aria-current]").click();
          resolve(partial);
        }, 1);
      }),
    ids[39],
  );
  expect(unfinished).toBe(true);
  await atStart(ids[39], "Chapter 40");
  await expect(panel()).toBeHidden();
});

test("turning the page while the tools still load is not undone", async ({ request }) => {
  const ids = await importBook(request, "many.epub", MANY);
  await open(ids[41]);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  await page.route("**/assists", async (route) => {
    await held;
    await route.continue();
  });
  await choose(20);
  await expect(firstLine()).toHaveText("Chapter 21");
  await expect(reader()).toHaveAttribute("data-pagination-ready", "true");
  await inPages((pages) => void pages.adjacent(1));
  await expect.poll(() => inPages((pages) => pages.index)).toBe(1);
  await expect(reader()).not.toHaveAttribute("data-ready", "true");
  release();
  await ready(ids[20]);
  expect(await inPages((pages) => pages.index)).toBe(1);
});

test("the way back and the neighbouring chapter buttons", async ({ request }) => {
  const ids = await importBook(request, "many.epub", MANY);
  await open(ids[61]);
  await turn(3);
  const left = await firstLine().textContent();
  await choose(70);
  await atStart(ids[70], "Chapter 71");
  await expect(page.locator("#reading-return")).toHaveText("↩ 回到刚才");
  await page.evaluate(() => {
    window.__jumpFlashAudit = { sawLoading: false, droppedPaged: false, sawAnchorFlash: false };
    const mo = new MutationObserver(() => {
      if (document.querySelector(".loading")) window.__jumpFlashAudit.sawLoading = true;
      if (!document.body.classList.contains("paged-reading")) window.__jumpFlashAudit.droppedPaged = true;
      if (document.querySelector(".anchor-flash")) window.__jumpFlashAudit.sawAnchorFlash = true;
    });
    mo.observe(document.body, { attributes: true, attributeFilter: ["class"], childList: true, subtree: true });
    window.__jumpFlashObserver = mo;
  });
  await page.locator("#reading-return").click();
  await ready(ids[61]);
  await expect(firstLine()).toHaveText(left);
  const audit = await page.evaluate(() => {
    window.__jumpFlashObserver?.disconnect();
    return window.__jumpFlashAudit;
  });
  expect(audit).toEqual({ sawLoading: false, droppedPaged: false, sawAnchorFlash: false });

  for (const [name, index] of [["下一章 →", 62], ["← 上一章", 61]]) {
    await tools(page, "more");
    await page.getByRole("link", { name, exact: true }).click();
    await atStart(ids[index], `Chapter ${index + 1}`);
  }
});

for (const kind of ["a one-chapter book", "a single article"])
  test(`${kind} lists its headings, marks the current one and opens it at the top`, async ({ request }) => {
    let id;
    if (kind === "a single article") {
      const text = Array.from({ length: 12 }, (_, h) =>
        [`# Section ${h + 1}`, ...Array.from({ length: 3 + (h % 4) }, (_, p) => `Paragraph ${p + 1}. ` + "The old road was long and quiet that night. ".repeat(3 + ((h * 3 + p) % 6)))].join("\n\n"),
      ).join("\n\n");
      id = (await (await request.post("/api/documents", { data: { title: "One article", text } })).json()).id;
    } else [id] = await importBook(request, "one.epub", ONE);
    await open(id);
    for (const section of [9, 4, 7]) {
      await tools(page, "outline");
      const heading = panel().getByRole("button", { name: new RegExp(`Section ${section}$`) });
      await heading.click();
      await expect(panel()).toBeHidden();
      await expect(firstLine()).toHaveText(new RegExp(`Section ${section}$`));
      const top = await inPages((pages) => pages.index);
      await inPages((pages) => void pages.adjacent(1));
      await expect.poll(() => inPages((pages) => pages.index)).toBe(top + 1);
      await ready(id);
      await inPages((pages) => void pages.adjacent(-1));
      await expect.poll(() => inPages((pages) => pages.index)).toBe(top);
      await ready(id);
      await expect(firstLine()).toHaveText(new RegExp(`Section ${section}$`));
      await tools(page, "outline");
      await expect(panel().locator("[aria-current]")).toHaveText(new RegExp(`Section ${section}$`));
      await expect(panel().locator("[aria-current]")).toBeInViewport();
      await panel().getByRole("button", { name: "关闭侧栏" }).click();
      await page.locator("#chrome-dismiss").click({ position: { x: 20, y: 150 } });
    }
  });
