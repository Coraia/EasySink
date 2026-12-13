import { test, expect } from '@playwright/test';
import { enableAll, focus, pageCount, pageIndex, read, readerDefaults, selectParagraph, tools } from './reader-helpers.js';

for (const reflow of [false, true]) for (const precise of [true, false]) {
  test(`drag selection has one paint in ${reflow ? 'reflow' : 'plain'} layout with ${precise ? 'custom highlights' : 'word fallback'}`, async ({ page, request }) => {
    await readerDefaults(page);
    await page.setViewportSize({ width: 1000, height: 800 });
    if (!precise) await page.addInitScript(() => Object.defineProperty(CSS, 'highlights', { value: undefined }));
    await enableAll(request);
    await request.patch('/api/profile', { data: { density: 0, vocab_size: 8000 } });
    const quote = 'second sentence carries the meaning forward for a while';
    const text = `A prominent contribution can change our understanding. The ${quote}. The third sentence closes the discussion with a careful observation.`;
    const doc = await (await request.post('/api/documents', { data: { title: 'Selection paint', text } })).json();
    await read(page, doc.id);
    // UA selection paint can be opaque even when its computed background is transparent.
    await page.addStyleTag({ content: '::selection { background-color: Highlight; color: HighlightText; }' });
    if (reflow) {
      await page.locator(`#article [data-word="${precise ? 'prominent' : 'contribution'}"]`).click();
      await page.locator('.annotation-pop [data-usage-action="need"]').click();
      await expect(page.locator('.annotation-pop [data-usage-action="need"]')).toBeEnabled();
      await page.getByRole('button', { name: '关闭注释', exact: true }).click();
      await expect(page.locator('#article .reflow-source-block').first()).toBeVisible();
      await expect(page.locator('#article')).not.toHaveAttribute('data-reflow-phase', 'preparing');
      await expect(page.locator('#article')).not.toHaveAttribute('data-reflow-phase', 'playing');
    }
    async function endpoint(word, end) {
      return page.locator(`#article [data-word="${word}"]`).evaluate((node, end) => {
        const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        const text = walker.nextNode(), range = document.createRange();
        range.setStart(text, end ? text.length - 1 : 0);
        range.setEnd(text, end ? text.length : 1);
        const box = range.getBoundingClientRect();
        return { x: end ? box.right - 0.5 : box.left + 0.5, y: box.top + box.height / 2 };
      }, end);
    }
    const start = await endpoint('second', false), end = await endpoint('while', true);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    if (precise) expect(await page.evaluate(() => CSS.highlights.has('reader-selection'))).toBe(false);
    await page.mouse.move(end.x, end.y, { steps: 20 });
    const nativeColor = await page.locator('#article [data-word="second"]').evaluate(node => getComputedStyle(node, '::selection').backgroundColor);
    if (precise) {
      expect(nativeColor).toBe('rgba(0, 0, 0, 0)');
      await expect.poll(() => page.evaluate(() => [...(CSS.highlights.get('reader-selection') || [])].map(range => range.toString()).join(''))).toBe(quote);
    } else {
      expect(nativeColor).not.toBe('rgba(0, 0, 0, 0)');
    }
    await expect(page.locator('#reading-selection')).toBeHidden();
    await page.mouse.up();
    await expect(page.locator('#reading-selection .selection-quote')).toHaveText(`已选原文 · ${quote}`);
    expect(await page.evaluate(() => getSelection().toString())).toBe(quote);
    if (precise) {
      expect(await page.evaluate(() => [...CSS.highlights.get('reader-selection')].map(range => range.toString()).join(''))).toBe(quote);
      await expect(page.locator('.reader')).toHaveClass(/precise-selection/);
    } else {
      await expect(page.locator('.reader')).not.toHaveClass(/precise-selection/);
      expect(await page.locator('#article .source-unit.is-selected:visible').allTextContents()).toEqual(quote.split(' '));
      await expect(page.locator('#article .source-unit.is-selected:visible').first()).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    }
    await expect(page.locator('[data-selection-edge="start"]')).toBeVisible();
    await expect(page.locator('[data-selection-edge="end"]')).toBeVisible();
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const menu = page.locator('#reading-selection');
    const copy = menu.getByRole('button', { name: '复制', exact: true });
    await expect(menu.locator('.selection-actions button').filter({ hasText: /^(查词|复制|划线)$/ })).toHaveText(['查词', '复制', '划线']);
    await page.keyboard.press('ControlOrMeta+c');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(quote);
    await page.evaluate(() => navigator.clipboard.writeText(''));
    await copy.click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(quote);
    await page.locator('[data-selection-edge="end"]').press('ArrowLeft');
    await expect(page.locator('#reading-selection .selection-quote')).toHaveText(`已选原文 · ${quote.slice(0, -1)}`);
    await page.keyboard.press('ControlOrMeta+c');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(quote.slice(0, -1));
    const handle = await page.locator('[data-selection-edge="end"]').boundingBox();
    const shorterEnd = await endpoint('for', true);
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(shorterEnd.x, shorterEnd.y, { steps: 12 });
    await page.mouse.up();
    const adjusted = quote.slice(0, quote.lastIndexOf(' for') + 4);
    await expect(page.locator('#reading-selection .selection-quote')).toHaveText(`已选原文 · ${adjusted}`);
    await page.keyboard.press('ControlOrMeta+c');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(adjusted);
    await page.evaluate(() => navigator.clipboard.writeText(''));
    await copy.click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(adjusted);
    await page.locator('[data-selection-edge="end"]').click();
    expect(await page.evaluate(() => getSelection().toString())).toBe(adjusted);
    expect(await page.locator('#article [data-word="second"]').evaluate(node => getComputedStyle(node, '::selection').backgroundColor))
      .toBe('rgba(0, 0, 0, 0)');
    await page.locator('[data-selection-action="lookup"]').click();
    await expect(page.locator('.annotation-pop')).toBeVisible();
    await page.getByRole('button', { name: '关闭注释', exact: true }).click();
    await page.locator('[data-selection-clear]').click();
    await expect(page.locator('#reading-selection')).toBeHidden();
    await expect(page.locator('#article .is-selected')).toHaveCount(0);
    await expect(page.locator('#article')).not.toHaveClass(/has-reader-selection/);
    if (precise) {
      expect(await page.evaluate(() => CSS.highlights.has('reader-selection'))).toBe(false);
      await expect.poll(() =>
        page.evaluate(() =>
          [...document.querySelectorAll('#article [data-block]')].every((el) => el.style.opacity === ''),
        ),
      ).toBe(true);
    }
  });
}

test('selection survives reflow but does not come back after seeking away and back', async ({ page, request }) => {
  await readerDefaults(page);
  await page.addInitScript(() => localStorage.setItem('wr2:page-layout', JSON.stringify('double')));
  await enableAll(request);
  await request.patch('/api/profile', { data: { density: 0, vocab_size: 8000 } });
  const quote = 'The reading window starts with a sentence that is easy to recognize.';
  const text = [quote, ...Array.from({ length: 48 }, (_, index) =>
    `Paragraph ${index + 1}. The story carries the meaning forward while the reader moves from one page to the next.`)].join('\n\n');
  const doc = await (await request.post('/api/documents', { data: { title: 'Selection after restoring', text } })).json();
  await read(page, doc.id);
  await expect(page.locator('#article')).toHaveAttribute('data-layout', 'double');
  expect(await pageCount(page)).toBeGreaterThan(2);
  await selectParagraph(page);

  const painted = () => page.evaluate(() =>
    [...(CSS.highlights.get('reader-selection') || [])].map(range => range.toString()).join(''));
  const menu = page.locator('#reading-selection');
  await expect.poll(painted).toBe(quote);

  const leaf = await page.locator('#article .page-leaf').first().elementHandle();
  await page.setViewportSize({ width: 1320, height: 900 });
  await expect.poll(() => leaf.evaluate(node => node.isConnected)).toBe(false);
  await expect.poll(painted).toBe(quote);
  await expect(menu).toBeVisible();

  const start = await pageIndex(page);
  await tools(page, 'progress');
  await page.locator('#reading-seek').fill('750');
  await expect.poll(() => pageIndex(page)).toBeGreaterThan(start);
  await page.locator('#seek-return').click();
  await expect.poll(() => pageIndex(page)).toBe(start);
  await focus(page);

  await expect.poll(() => page.evaluate(() => CSS.highlights.get('reader-selection')?.size ?? 0)).toBe(0);
  await expect(page.locator('#article .source-unit.is-selected')).toHaveCount(0);
  await expect(menu).toBeHidden();
  expect(await page.evaluate(() => getSelection().toString())).toBe('');
});

test('same-block selection change and note save trigger and clean up highlight repaint invalidation (#172)', async ({ page, request }) => {
  await readerDefaults(page);
  await page.setViewportSize({ width: 1000, height: 800 });
  await enableAll(request);
  await request.patch('/api/profile', { data: { density: 0, vocab_size: 8000 } });
  const text = 'Believers gathered for the agapae in evening worship.';
  const doc = await (await request.post('/api/documents', { data: { title: 'Note repaint #172', text } })).json();
  await read(page, doc.id);

  async function endpoint(word, end) {
    return page.locator(`#article [data-word="${word}"]`).evaluate((node, end) => {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      const textNode = walker.nextNode(), range = document.createRange();
      range.setStart(textNode, end ? textNode.length - 1 : 0);
      range.setEnd(textNode, end ? textNode.length : 1);
      const box = range.getBoundingClientRect();
      return { x: end ? box.right - 0.5 : box.left + 0.5, y: box.top + box.height / 2 };
    }, end);
  }

  // Record every opacity invalidation nudge on [data-block] elements.
  await page.evaluate(() => {
    window.__opacityNudges = [];
    const obs = new MutationObserver((records) => {
      for (const rec of records) {
        if (rec.target.matches?.('[data-block]') && rec.target.style.opacity === '0.999') {
          window.__opacityNudges.push(rec.target.dataset.block);
        }
      }
    });
    obs.observe(document.querySelector('#article'), {
      subtree: true,
      attributes: true,
      attributeFilter: ['style'],
    });
  });

  // Select "the agapae", wait for any initial repaint to settle, then shrink within the same block.
  const start = await endpoint('the', false), end = await endpoint('agapae', true);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 12 });
  await page.mouse.up();
  await expect(page.locator('#reading-selection .selection-quote')).toHaveText('已选原文 · the agapae');
  await expect.poll(() => page.evaluate(() =>
    [...document.querySelectorAll('#article [data-block]')].every((el) => el.style.opacity === ''),
  )).toBe(true);

  await page.evaluate(() => { window.__opacityNudges = []; });
  await page.locator('[data-selection-edge="end"]').press('ArrowLeft');
  await expect(page.locator('#reading-selection .selection-quote')).toHaveText('已选原文 · the agapa');
  await expect.poll(() => page.evaluate(() => ({
    nudges: window.__opacityNudges.length > 0,
    clean: [...document.querySelectorAll('#article [data-block]')].every((el) => el.style.opacity === ''),
  }))).toEqual({ nudges: true, clean: true });

  // Clear selection, re-select "agapae", write and save a note, then clear selection.
  await page.locator('[data-selection-clear]').click();
  await expect(page.locator('#reading-selection')).toBeHidden();
  const aStart = await endpoint('agapae', false), aEnd = await endpoint('agapae', true);
  await page.mouse.move(aStart.x, aStart.y);
  await page.mouse.down();
  await page.mouse.move(aEnd.x, aEnd.y, { steps: 8 });
  await page.mouse.up();
  await expect(page.locator('#reading-selection .selection-quote')).toHaveText('已选原文 · agapae');

  await page.locator('[data-selection-action="notes"]').click();
  await expect.poll(() => page.evaluate(() =>
    [...document.querySelectorAll('#article [data-block]')].every((el) => el.style.opacity === ''),
  )).toBe(true);
  await page.evaluate(() => { window.__opacityNudges = []; });
  await page.locator('#note-body').fill('Love feast in early church');
  await expect(page.locator('#note-state')).toContainText('已保存到本机');

  await expect.poll(() => page.evaluate(() => ({
    nudges: window.__opacityNudges.length > 0,
    notes: [...(CSS.highlights.get('reader-notes') || [])].map((r) => r.toString()),
    connected: [...(CSS.highlights.get('reader-notes') || [])].every(
      (r) => r.startContainer.isConnected && r.endContainer.isConnected,
    ),
    clean: [...document.querySelectorAll('#article [data-block]')].every((el) => el.style.opacity === ''),
  }))).toEqual({
    nudges: true,
    notes: ['agapae'],
    connected: true,
    clean: true,
  });
  await expect(page.locator('.note-lines .note-line')).toHaveCount(1);

  await page.locator('#note-done').click();
  await page.evaluate(() => { window.__opacityNudges = []; });
  await page.locator('[data-selection-clear]').click();
  await expect(page.locator('#reading-selection')).toBeHidden();
  await expect.poll(() => page.evaluate(() => ({
    hasSelection: CSS.highlights.has('reader-selection'),
    selectedUnits: document.querySelectorAll('#article .source-unit.is-selected').length,
    nudges: window.__opacityNudges.length > 0,
    clean: [...document.querySelectorAll('#article [data-block]')].every((el) => el.style.opacity === ''),
  }))).toEqual({
    hasSelection: false,
    selectedUnits: 0,
    nudges: true,
    clean: true,
  });
});
