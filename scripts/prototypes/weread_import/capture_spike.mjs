// Feasibility spike, not product code: capture one WeRead chapter by hooking
// canvas fillText (the weread-exporter approach) and rebuild paragraphs.
// Use only on free preview chapters or books you own:
//   node scripts/prototypes/weread_import/capture_spike.mjs <reader-url> [out.json]
import { writeFileSync } from "node:fs";
import { chromium } from "playwright";

const [url, out] = process.argv.slice(2);
if (!url?.startsWith("https://weread.qq.com/web/reader/")) {
  console.error(
    "usage: capture_spike.mjs https://weread.qq.com/web/reader/<id> [out.json]",
  );
  process.exit(2);
}

function rebuild(glyphs) {
  const lines = [];
  for (const [text, x, y, font] of glyphs) {
    const size = Number.parseFloat(font);
    const last = lines.at(-1);
    if (!last || Math.abs(y - last.y) > 1) lines.push({ x, y, size, text });
    else last.text += text;
  }
  const blocks = [];
  let prev = null;
  for (const line of lines) {
    const gap = prev ? line.y - prev.y : Infinity;
    if (!prev || line.size !== prev.size || gap > line.size * 2.4 || gap < 0) {
      blocks.push({
        type: line.size > 24 ? "heading" : "paragraph",
        size: line.size,
        text: line.text,
      });
    } else {
      const block = blocks.at(-1);
      const joinsDirectly =
        /[\s-]$/.test(block.text) || /[\u3400-\u9fff]$/.test(block.text);
      block.text += (joinsDirectly ? "" : " ") + line.text;
    }
    prev = line;
  }
  return blocks.map((b) => ({ ...b, text: b.text.trim() }));
}

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1280, height: 900 },
  locale: "zh-CN",
});
await context.addCookies([
  {
    name: "wr_useHorizonReader",
    value: "0",
    domain: "weread.qq.com",
    path: "/",
  },
]);
const page = await context.newPage();
await page.addInitScript(() => {
  window.__glyphs = [];
  const fillText = CanvasRenderingContext2D.prototype.fillText;
  CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
    if (!String(text).startsWith("abcdefghijklmn"))
      window.__glyphs.push([String(text), x, y, this.font]);
    return fillText.call(this, text, x, y, ...rest);
  };
});
await page.goto(url, { waitUntil: "networkidle", timeout: 60_000 });
for (let i = 0; i < 40; i++) {
  await page.mouse.wheel(0, 3000);
  await page.waitForTimeout(300);
}
const { glyphs, footer } = await page.evaluate(() => ({
  glyphs: window.__glyphs,
  footer: document.querySelector(".readerFooter_button")?.innerText ?? null,
}));
await browser.close();

const blocks = rebuild(glyphs);
const result = { url, footer, glyphs: glyphs.length, blocks };
if (out) writeFileSync(out, JSON.stringify(result, null, 2));
console.log(
  `${glyphs.length} glyphs -> ${blocks.length} blocks; footer: ${footer}`,
);
for (const block of blocks.slice(0, 12))
  console.log(`[${block.type}] ${block.text.slice(0, 160)}`);
