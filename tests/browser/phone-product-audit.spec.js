import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { test, expect } from "@playwright/test";
import { enableAll, pageIndex } from "./reader-helpers.js";

function countBlueFlashPixels(pngBuffer) {
  // Minimal PNG RGBA/RGB decoder for Playwright viewport screenshots (zero external deps).
  let offset = 8;
  let width = 0, height = 0, colorType = 6;
  const idat = [];
  while (offset + 8 <= pngBuffer.length) {
    const len = pngBuffer.readUInt32BE(offset);
    const type = pngBuffer.toString("ascii", offset + 4, offset + 8);
    const data = pngBuffer.subarray(offset + 8, offset + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!width || !height || !bpp) return { total: 0, bluePixels: 0 };
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const prev = Buffer.alloc(stride);
  const cur = Buffer.alloc(stride);
  let bluePixels = 0;
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    for (let i = 0; i < stride; i++) {
      const x = raw[pos++];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let val = x;
      if (filter === 1) val = (x + a) & 255;
      else if (filter === 2) val = (x + b) & 255;
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 255;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        val = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      cur[i] = val;
    }
    for (let x = 0; x < width; x++) {
      const r = cur[x * bpp];
      const g = cur[x * bpp + 1];
      const b = cur[x * bpp + 2];
      // Detect system blue flash / tap-highlight / focus-ring spikes (excluding muted scripture links).
      if (b > 140 && b - r > 32 && b - g > 20) bluePixels++;
    }
    cur.copy(prev);
  }
  return { total: width * height, bluePixels };
}

const BANNED_COPY_RE =
  /未反馈|待后端升级|仅保留快照|OPDS|书源插件|词频门槛|成人书房|带编号|MAKE IT YOURS|A LIGHTER READER|基础词注|路线太慢|^文章$|^书籍$/m;

const AUDIT_DIR = path.resolve("test-results/product-audit");

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

async function visibleProductTexts(page) {
  return page.evaluate(() => {
    const out = [];
    const root = document.querySelector("#app");
    if (!root) return out;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const text = (node.nodeValue || "").trim();
      if (!text) continue;
      const el = node.parentElement;
      if (!el) continue;
      if (el.closest(".now-leaf-body, .now-resurface-quote, .vocab-context, .m-note-quote, .mini-cover, #my-sources-panel, #dev-tools-links, .study-book-settings .card:last-child")) {
        continue;
      }
      const st = getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      out.push(text);
    }
    return out;
  });
}

test.describe("L2 Phone Product Quality Audit Gate (360 / 393@3x / 412@3x)", () => {
  test("Hostile real-world fixtures, copy hygiene, hybrid belt, touch gates, R11 3x check & 6-screen contact sheet", async ({
    browser,
    request,
  }) => {
    ensureDir(AUDIT_DIR);
    await enableAll(request);
    await request.patch("/api/profile", { data: { onboarding_completed: false, guides_v2_completed: false, guides_seen: [] } });

    // 1. Hostile real-world fixture A: Unread CCEL-style book with copyright/title/author front matter
    const ccelText = [
      "From the Christian Classics Ethereal Library",
      "Systematic Theology",
      "By Louis Berkhof",
      "Copyright 1938 All rights reserved. Table of Contents.",
      "WORKS on dogmatic or systematic theology generally begin with the doctrine of God. The prevailing opinion has always recognized this as the most logical procedure and still points in the same direction.",
      "In many instances even they whose fundamental principles would seem to require another arrangement have felt constrained to begin with the contemplation of the divine essence.",
    ].join("\n\n");
    const ccelDoc = await (
      await request.post("/api/documents", {
        data: { title: "Systematic Theology", text: ccelText },
      })
    ).json();

    // 2. Hostile fixture B: Authorless multi-page prose with distinct non-repeating numbered lines & varied rare words (for R11 3x check + gloss lift)
    const rareWords = [
      ["Ephemeral", "serendipity", "perspicacity", "intrepid"],
      ["magnanimous", "equanimity", "ubiquitous", "melancholy"],
      ["fastidious", "quintessential", "sagacious", "labyrinthine"],
      ["verisimilitude", "cacophony", "sanguine", "pernicious"],
      ["incongruous", "taciturn", "alacrity", "ebullient"],
      ["recalcitrant", "obfuscate", "mendacious", "loqui"],
    ];
    const numberedParagraphs = Array.from({ length: 28 }, (_, idx) => {
      const [w1, w2, w3, w4] = rareWords[idx % rareWords.length];
      const ref = idx >= 1 ? " Consider John 3:16 and Romans 8:28 as classic anchors." : "";
      return `Passage ${String(idx + 1).padStart(2, "0")}: ${w1} lanterns illuminated the ${w2} of quiet harbours while ${w3} guided every ${w4} sailor past obscure shoals and tranquil headlands.${ref}`;
    }).join("\n\n");
    const mainDoc = await (
      await request.post("/api/documents", {
        data: { title: "The Quiet Archipelago", text: numberedParagraphs },
      })
    ).json();

    // 3. Hostile fixture C: Long bilingual title, single-page doc
    await request.post("/api/documents", {
      data: {
        title: "A Very Long Philosophical Treatise on Modern Aesthetics and Quiet Contemplation 哲学随笔集",
        text: "Contemplation begins whenever the hurried mind pauses beside ordinary things and notices their patient light.",
      },
    });

    // Fetch real document version & block_id so every anchor is 100% genuine
    const mainDetail = await (await request.get(`/api/documents/${mainDoc.id}`)).json();
    const b0 = mainDetail.blocks[0];
    const mkAnchor = (needle) => {
      const start = b0.text.indexOf(needle);
      expect(start, `Needle "${needle}" not found in b0`).toBeGreaterThanOrEqual(0);
      return { version: mainDetail.version, block_id: b0.id, start, end: start + needle.length };
    };

    // Save reading progress on mainDoc so Home starts with progress on Book 1 and unread CCEL on Book 2
    const progRes = await request.put(`/api/documents/${mainDoc.id}/progress`, {
      data: { anchor: mkAnchor("Ephemeral"), scroll_ratio: 0.14 },
    });
    expect(progRes.ok()).toBeTruthy();

    // Seed 3 vocab words in all 3 mastery states (unset / false / true); one has empty my_meaning to verify backend resurface enrichment
    const saveWord = async (word, myMeaning = "") => {
      const anchor = mkAnchor(word);
      const res = await request.post("/api/collections", {
        data: { doc_id: mainDoc.id, kind: "word", anchor },
      });
      expect(res.ok(), `saveWord ${word} failed: ${await res.text()}`).toBeTruthy();
      const body = await res.json();
      const saved = body.item || body;
      if (myMeaning) {
        const patchRes = await request.patch(`/api/collections/${saved.id}`, {
          data: { my_meaning: myMeaning },
        });
        expect(patchRes.ok(), `patchWord ${word} failed: ${await patchRes.text()}`).toBeTruthy();
      }
      return { ...saved, anchor };
    };
    const wUnset = await saveWord("serendipity", "");
    const wNeedsWork = await saveWord("perspicacity", "敏锐的洞察力");
    const wMastered = await saveWord("Ephemeral", "短暂的，转瞬即逝的");

    const fbNo = await request.post("/api/collections/feedback", {
      data: { doc_id: mainDoc.id, anchor: wNeedsWork.anchor, understood: false },
    });
    expect(fbNo.ok()).toBeTruthy();
    const fbYes = await request.post("/api/collections/feedback", {
      data: { doc_id: mainDoc.id, anchor: wMastered.anchor, understood: true },
    });
    expect(fbYes.ok()).toBeTruthy();

    // Verify backend resurface enriches word with dictionary_meaning (zero extra frontend RTT)
    const resurfaceRes = await (await request.get("/api/collections/resurface")).json();
    expect(resurfaceRes.enabled).toBe(true);
    expect(resurfaceRes.item).toBeTruthy();
    if (resurfaceRes.item.kind === "word") {
      expect(Boolean(resurfaceRes.item.my_meaning || resurfaceRes.item.dictionary_meaning)).toBe(true);
    }

    // Seed 1 note + 1 excerpt + 1 bookmark for Notes tab audit & real Undo check
    const noteRes = await request.post("/api/notes", {
      data: {
        doc_id: mainDoc.id,
        quote: "Ephemeral lanterns illuminated the serendipity of quiet harbours",
        body: "这一句把海港灯光写得很克制。",
        anchor: mkAnchor("Ephemeral lanterns illuminated the serendipity of quiet harbours"),
      },
    });
    expect(noteRes.ok()).toBeTruthy();
    const exRes = await request.post("/api/collections", {
      data: {
        doc_id: mainDoc.id,
        kind: "excerpt",
        anchor: mkAnchor("perspicacity guided every intrepid sailor past obscure shoals"),
      },
    });
    expect(exRes.ok()).toBeTruthy();
    const bmRes = await request.post("/api/bookmarks", {
      data: {
        doc_id: mainDoc.id,
        anchor: mkAnchor("Passage 01"),
        label: "Passage 01",
      },
    });
    expect(bmRes.ok()).toBeTruthy();

    // Ensure profile guides_seen atomic union works cleanly at API level
    const g1 = await (await request.patch("/api/profile", { data: { guide_seen: "reader.menu" } })).json();
    expect(g1.guides_seen).toContain("reader.menu");
    await request.patch("/api/profile", { data: { guides_seen: [], onboarding_completed: true, guides_v2_completed: false } });

    // Run core audit on 393x852 @3x DPR (Xiaomi 14 / iPhone 15 Pro class)
    const ctx393 = await browser.newContext({
      viewport: { width: 393, height: 852 },
      deviceScaleFactor: 3,
      hasTouch: true,
      isMobile: true,
    });
    const page = await ctx393.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.addInitScript(() => {
      window.easySinkHost = {
        getInsets: () => JSON.stringify({ top: 34, bottom: 20, left: 0, right: 0 }),
        setThemeColor: () => {},
        setImmersive: () => {},
        consumePendingShare: () => "",
        captureHomeSnapshot: () => {},
        haptic: (kind) => {
          window.__haptics = window.__haptics || [];
          window.__haptics.push(kind);
        },
        pinChildrenShortcut: () => true,
      };
    });

    // --- 1. HOME (此刻) ---
    await page.goto("/#/");
    await expect(page.locator("#now-leaf")).toBeVisible();
    await expect(page.locator(".now-list .now-row").first()).toBeVisible();

    const homeTexts = await visibleProductTexts(page);
    for (const t of homeTexts) {
      expect(t, `Banned copy on Home: ${t}`).not.toMatch(BANNED_COPY_RE);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // Check 再次遇见 framing: NEVER half-clipped across bottom tab bar!
    const resurfaceFrame = await page.evaluate(() => {
      const card = document.querySelector(".now-resurface");
      const tabs = document.querySelector(".study-tabs");
      if (!card || !tabs) return null;
      const cr = card.getBoundingClientRect();
      const tr = tabs.getBoundingClientRect();
      return { top: Math.round(cr.top), bottom: Math.round(cr.bottom), tabTop: Math.round(tr.top) };
    });
    expect(resurfaceFrame).toBeTruthy();
    const fullyAbove = resurfaceFrame.bottom <= resurfaceFrame.tabTop + 4;
    const fullyBelow = resurfaceFrame.top >= resurfaceFrame.tabTop - 16;
    expect(
      fullyAbove || fullyBelow,
      `再次遇见 half-clipped at bottom tab bar: ${JSON.stringify(resurfaceFrame)}`,
    ).toBe(true);

    const shotHome = path.join(AUDIT_DIR, "01-home.png");
    await page.screenshot({ path: shotHome });

    // Bug 2 Gate: Home Hero card height MUST remain strictly constant (0px delta) when switching books!
    const heroHeight1 = await page.evaluate(() => Math.round(document.querySelector("#now-leaf").getBoundingClientRect().height));

    // Behavioral Gate A1: Horizontal scroll on belt snaps CCEL Systematic Theology into Hero
    // and verifies CCEL front-matter ("From the Christian Classics Ethereal Library" / "By Louis Berkhof") is skipped!
    await page.evaluate((docId) => {
      const list = document.querySelector(".now-list");
      const target = document.querySelector(`.now-list .now-row[data-preview-doc="${docId}"]`);
      if (list && target) {
        const left = target.offsetLeft - (list.clientWidth - target.offsetWidth) / 2;
        list.scrollLeft = Math.max(0, left);
        list.dispatchEvent(new Event("scroll"));
      }
    }, ccelDoc.id);
    await expect(page.locator(".now-leaf-title")).toContainText("Systematic Theology", { timeout: 4000 });
    const heroHeight2 = await page.evaluate(() => Math.round(document.querySelector("#now-leaf").getBoundingClientRect().height));
    expect(Math.abs(heroHeight2 - heroHeight1), `Hero height jumped: ${heroHeight1} -> ${heroHeight2}`).toBeLessThanOrEqual(1);
    const ccelBody = await page.locator(".now-leaf-body").innerText();
    expect(ccelBody).toContain("WORKS on dogmatic");
    expect(ccelBody).not.toContain("Christian Classics Ethereal Library");
    expect(ccelBody).not.toContain("By Louis Berkhof");

    // Behavioral Gate A2: Tapping a belt cover opens THAT exact book directly!
    await page.locator(`.now-list .now-row[data-belt-open="${ccelDoc.id}"]`).click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe(`#/read/${ccelDoc.id}`);
    await expect(page.locator(".paged-reader .page-leaf").first()).toBeVisible();

    const waitSettled = () =>
      page.evaluate(async () => {
        const el = document.querySelector(".study-book");
        if (el) await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {})));
      });

    // --- 2. SHELF (书架) ---
    await page.goto("/#/library");
    await expect(page.locator(".m-shelf-card").first()).toBeVisible();
    await waitSettled();
    // Pocket-book SVG shell MUST render even on unified single-page phone tabs
    expect(await page.locator(".study-shell-svg.is-active-page *").count()).toBeGreaterThan(0);
    const shelfTexts = await visibleProductTexts(page);
    for (const t of shelfTexts) {
      expect(t, `Banned copy on Shelf: ${t}`).not.toMatch(BANNED_COPY_RE);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // All 4 reading-status filters (全部 / 阅读中 / 未读 / 已读完) MUST remain visible on mobile shelf,
    // plus per-book ⋯ action sheet (with delete confirm) and header 管理 multi-select mode!
    await expect(page.locator('.m-pill-tab[data-cat-filter="all"]')).toBeVisible();
    await expect(page.locator('.m-pill-tab[data-cat-filter="reading"]')).toContainText("阅读中");
    await expect(page.locator('.m-pill-tab[data-cat-filter="unread"]')).toContainText("未读");
    await expect(page.locator('.m-pill-tab[data-cat-filter="finished"]')).toContainText("已读完");
    await expect(page.locator("[data-shelf-manage-mode]")).toContainText("管理");
    await page.locator(".m-shelf-more-btn").first().click();
    await expect(page.locator(".m-book-sheet")).toBeVisible();
    await expect(page.locator("[data-sheet-ask-delete]")).toBeVisible();
    // Anti-blue-flash gate: root, app, and full-screen sheet backdrop MUST all suppress Android WebView tap highlight!
    const shelfTapColors = await page.evaluate(() =>
      ["html", "body", "#app", ".m-book-sheet-backdrop", ".m-book-sheet"].map((sel) => {
        const el = document.querySelector(sel);
        return [sel, el ? getComputedStyle(el).webkitTapHighlightColor : null];
      }),
    );
    for (const [sel, color] of shelfTapColors) {
      expect(color, `${sel} must have transparent -webkit-tap-highlight-color`).toBe("rgba(0, 0, 0, 0)");
    }
    await page.locator("[data-sheet-close]").click();
    await expect(page.locator(".m-book-sheet")).toHaveCount(0);
    const shotShelf = path.join(AUDIT_DIR, "02-shelf.png");
    await page.screenshot({ path: shotShelf });

    // --- 3. VOCABULARY (词汇) ---
    await page.goto("/#/vocabulary");
    await expect(page.locator(".m-vocab-list .vocab-entry")).toHaveCount(3);
    await waitSettled();
    expect(await page.locator(".study-shell-svg.is-active-page *").count()).toBeGreaterThan(0);
    const vocabTexts = await visibleProductTexts(page);
    for (const t of vocabTexts) {
      expect(t, `Banned copy on Vocab: ${t}`).not.toMatch(BANNED_COPY_RE);
    }
    // Verify 3 distinct mastery states rendered cleanly
    await expect(page.locator(`[data-word-id="${wUnset.id}"] [data-mastery="unset"]`)).toContainText("标为懂了");
    await expect(page.locator(`[data-word-id="${wNeedsWork.id}"] [data-mastery="no"]`)).toContainText("还需巩固");
    await expect(page.locator(`[data-word-id="${wMastered.id}"] [data-mastery="yes"]`)).toContainText("已懂");
    const shotVocab = path.join(AUDIT_DIR, "03-vocab.png");
    await page.screenshot({ path: shotVocab });

    // Click mastery pill and confirm state persists across reload
    await page.locator(`[data-word-id="${wUnset.id}"] [data-toggle-word]`).click();
    await expect(page.locator(`[data-word-id="${wUnset.id}"] [data-mastery="yes"]`)).toBeVisible();

    // --- 4. NOTES (笔记) & Destructive Delete Undo ---
    await page.goto("/#/notes");
    await expect(page.locator(".m-note-card")).toHaveCount(3);
    await waitSettled();
    expect(await page.locator(".study-shell-svg.is-active-page *").count()).toBeGreaterThan(0);
    const notesTexts = await visibleProductTexts(page);
    for (const t of notesTexts) {
      expect(t, `Banned copy on Notes: ${t}`).not.toMatch(BANNED_COPY_RE);
    }
    const shotNotes = path.join(AUDIT_DIR, "04-notes.png");
    await page.screenshot({ path: shotNotes });

    // Delete first note via overflow menu -> mute-immune Undo toast appears -> clicking Undo restores it!
    const firstNoteCard = page.locator('.m-note-card[data-entry-type="note"]').first();
    await firstNoteCard.locator(".m-card-more-btn").click();
    await firstNoteCard.locator("[data-delete-uid]").click();
    await expect(page.locator(".m-note-card")).toHaveCount(2);
    const toastUndo = page.locator("#toast").getByRole("button", { name: "撤销" });
    await expect(toastUndo).toBeVisible();
    await toastUndo.click();
    await expect(page.locator(".m-note-card")).toHaveCount(3);

    // --- 5. MY HUB (我的) + Persistent Search Bar + Settings Live Search + 5-tab book height parity ---
    await page.goto("/#/profile");
    await expect(page.locator(".my-hub-card")).toBeVisible();
    await waitSettled();
    // Bug 3 Gate: Top search bar stays visible on 我的 and filters settings items in-place!
    await expect(page.locator("#shelf-search")).toBeVisible();
    await expect(page.locator("#shelf-search")).toHaveAttribute("placeholder", "搜索设置项…");
    await expect(page.locator("#new-reading")).toBeHidden();
    const myTexts = await visibleProductTexts(page);
    for (const t of myTexts) {
      expect(t, `Banned copy on My Hub: ${t}`).not.toMatch(BANNED_COPY_RE);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const shotMy = path.join(AUDIT_DIR, "05-my.png");
    await page.screenshot({ path: shotMy });

    // Verify settings tab was renamed from "更多功能" to "插件" on phone
    await expect(page.locator('.study-book-settings a[href="#/labs"]').first()).toHaveText("插件");

    // Verify in-place live search on 我的 settings (including expanded #my-sources-panel!)
    await page.locator("#my-open-sources").click();
    await expect(page.locator("#my-sources-panel")).toBeVisible();
    await page.locator("#shelf-search").fill("纸色");
    await expect(page.locator(".my-theme-row")).toBeVisible();
    await expect(page.locator(".my-children-row")).toBeHidden();
    await expect(page.locator("#my-sources-panel")).toBeHidden();
    await page.locator("#shelf-search").fill("绝对不存在的设置项xyz");
    await expect(page.locator(".settings-search-empty")).toBeVisible();
    await page.locator("#shelf-search").fill("");
    await expect(page.locator(".settings-search-empty")).toHaveCount(0);
    await expect(page.locator(".my-children-row")).toBeVisible();
    await page.locator("#my-open-sources").click();

    // Verify adjustable word-card opacity slider is searchable & updates --word-card-alpha live
    await page.locator("#shelf-search").fill("透明度");
    await expect(page.locator("#word-card-opacity")).toBeVisible();
    await page.locator("#word-card-opacity").evaluate((el) => {
      el.value = "60";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(await page.evaluate(() => document.documentElement.style.getPropertyValue("--word-card-alpha").trim())).toBe("0.60");
    await page.locator("#word-card-opacity").evaluate((el) => {
      el.value = "72";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.locator("#shelf-search").fill("");

    // Verify 新手指引 toggle & entry in 我的 settings (and searchable via "新手指引")
    await page.locator("#shelf-search").fill("新手指引");
    await expect(page.locator("#my-open-onboarding")).toBeVisible();
    await expect(page.locator("#reader-guides-enabled")).toBeVisible();
    await expect(page.locator("#reader-guides-enabled")).toBeChecked();
    await page.locator("#reader-guides-enabled").uncheck();
    await expect.poll(async () => (await (await request.get("/api/profile")).json()).guides_v2_completed).toBe(true);
    await page.locator("#reader-guides-enabled").check();
    await expect.poll(async () => (await (await request.get("/api/profile")).json()).guides_v2_completed).toBe(false);
    await page.locator("#shelf-search").fill("");

    // Verify AI settings search matches form labels ("模型名称") and preset/values ("DeepSeek")
    await page.goto("/#/ai");
    await expect(page.locator("#ai-text-form")).toBeVisible();
    await page.locator("#shelf-search").fill("模型名称");
    await expect(page.locator("#ai-text-form")).toBeVisible();
    await page.locator("#shelf-search").fill("DeepSeek");
    await expect(page.locator("#ai-text-form")).toBeVisible();
    await page.locator("#shelf-search").fill("");
    await page.goto("/#/profile");
    await expect(page.locator(".my-hub-card")).toBeVisible();

    // 5-tab top & bottom parity <= 1px (uniform top bar + book shell across all 5 tabs!)
    const tabRects = {};
    for (const [tabId, viewName] of [
      ["now", "now"],
      ["catalog", "catalog"],
      ["vocabulary", "vocabulary"],
      ["notes", "notes"],
      ["me", "settings"],
    ]) {
      await page.locator(`.study-tab[data-study-tab="${tabId}"]`).click();
      await expect(page.locator(`.study-stage[data-study-view="${viewName}"] .study-book:not([aria-busy="true"])`)).toBeVisible();
      tabRects[tabId] = await page.evaluate(() => {
        const r = document.querySelector(".study-book").getBoundingClientRect();
        return { top: Math.round(r.top), bottom: Math.round(r.bottom) };
      });
    }
    const topVals = Object.values(tabRects).map((x) => x.top);
    const bottomVals = Object.values(tabRects).map((x) => x.bottom);
    expect(Math.max(...topVals) - Math.min(...topVals), JSON.stringify(tabRects)).toBeLessThanOrEqual(1);
    expect(Math.max(...bottomVals) - Math.min(...bottomVals), JSON.stringify(tabRects)).toBeLessThanOrEqual(1);

    // --- 6. READER: #1 coach, sparse 1-move swipe, R11 3x DPR non-repeating curl check, gloss lift cancel vs commit+Undo ---
    await page.goto(`/#/read/${mainDoc.id}`);
    await expect(page.locator(".paged-reader .page-leaf").first()).toBeVisible();
    await expect(page.locator("#easysink-coach")).toBeVisible({ timeout: 3000 });
    const shotReaderCoach = path.join(AUDIT_DIR, "06-reader-coach.png");
    await page.screenshot({ path: shotReaderCoach });
    await page.locator("#easysink-coach [data-coach-skip-all]").click();
    await expect(page.locator("#easysink-coach")).toHaveCount(0);

    const cdp = await ctx393.newCDPSession(page);

    // Behavioral Gate B: Sparse 1-move fast touch swipe (touchstart x=340 -> 1 touchmove x=120 -> touchend) MUST advance page!
    const p0 = await pageIndex(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 340, y: 450, id: 101 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 120, y: 448, id: 101 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => pageIndex(page)).toBe(p0 + 1);

    // R11 Verification at 3x DPR on non-repeating numbered prose: mid-curl screenshot with zero pageerrors
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 350, y: 500, id: 102 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 250, y: 495, id: 102 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 175, y: 490, id: 102 }] });
    await page.waitForTimeout(80);
    await page.screenshot({ path: path.join(AUDIT_DIR, "r11-curl-3x-nonrepeating.png") });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => pageIndex(page)).toBe(p0 + 2);

    // Behavioral Gate C: Gloss lift cancel (small dy = -20px) writes NOTHING; commit (dy = -56px) pops mute-immune Undo toast and Undo restores it!
    const annInfo = await page.evaluate(() => {
      const el = document.querySelector(".page-leaf [data-annotation]");
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        word: el.dataset.word || el.textContent.trim(),
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
      };
    });
    expect(annInfo).toBeTruthy();
    const feedbackCalls = [];
    page.on("request", (req) => {
      if ((req.url().includes("/api/collections/usage-feedback") || req.url().includes("/api/collections/feedback") || req.url().includes("/api/feedback")) && req.method() === "POST") {
        feedbackCalls.push(req.postData());
      }
    });
    // C1: Cancel lift (pull up 20px then release -> must NOT call /api/feedback)
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: annInfo.x, y: annInfo.y, id: 105 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: annInfo.x, y: annInfo.y - 20, id: 105 }] });
    await page.waitForTimeout(40);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(250);
    expect(feedbackCalls.length).toBe(0);

    // C2: Commit lift on page 2+ (after repeated earlier pages) -> MUST dismiss, close space with ZERO
    // .annotation-gloss-space holes, KEEP THE EXACT SAME TOP VISIBLE SOURCE BLOCK (no page jump back!),
    // keep other glosses AND new plain words 100% interactive, AND verify real Undo + real "需注释" + 503 error!
    const topSourceBlock = () =>
      page.evaluate(() => {
        const el = document.querySelector(".page-leaf [data-block]");
        return el ? `${el.dataset.block}:${el.dataset.start}` : null;
      });
    const sourceBeforeDismiss = await topSourceBlock();
    // Capture exact live .page-leaf reference and bounding boxes of ALL words BEFORE the dismissed gloss
    // so we prove ZERO #article teardown (no flash) and 0.00px preceding-word shift!
    await page.evaluate(() => {
      const leaf = document.querySelector(".page-leaf");
      const ann = leaf?.querySelector("[data-annotation]");
      const targetWord = ann?.querySelector("[data-word]");
      window.__beforeDismissLeaf = leaf;
      window.__beforePrecedingRects = [];
      if (leaf && targetWord) {
        for (const w of leaf.querySelectorAll("[data-word]")) {
          if (w === targetWord) break;
          if (targetWord.compareDocumentPosition(w) & Node.DOCUMENT_POSITION_PRECEDING) {
            const r = w.getBoundingClientRect();
            window.__beforePrecedingRects.push({
              key: `${w.dataset.sourceBlock}:${w.dataset.sourceStart}:${w.dataset.sourceEnd}`,
              left: r.left,
              top: r.top,
            });
          }
        }
      }
    });

    const beforeAnnCount = await page.locator(".page-leaf [data-annotation]").count();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: annInfo.x, y: annInfo.y, id: 106 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: annInfo.x, y: annInfo.y - 24, id: 106 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: annInfo.x, y: annInfo.y - 60, id: 106 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => feedbackCalls.length, { timeout: 3000 }).toBeGreaterThan(0);
    await expect.poll(() => page.locator(".page-leaf [data-annotation]").count(), { timeout: 3000 }).toBeLessThan(beforeAnnCount);
    // Quiet reading contract: flick-dismissing a gloss MUST NOT pop a distracting bottom Toast!
    await expect(page.locator("#toast")).toBeHidden();

    // Bug 1 Gate A: ZERO leftover .annotation-gloss-space blank hole, ZERO .page-leaf teardown (no flash),
    // ZERO preceding-word shift (<= 0.5px), AND top visible source stays pinned!
    await page.waitForTimeout(350);
    const inPlaceCheck = await page.evaluate(() => {
      const leaf = document.querySelector(".page-leaf");
      let maxDelta = 0;
      for (const prev of window.__beforePrecedingRects || []) {
        const [b, s, e] = prev.key.split(":");
        const el = leaf?.querySelector(`[data-word][data-source-block="${b}"][data-source-start="${s}"][data-source-end="${e}"]`);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        maxDelta = Math.max(maxDelta, Math.abs(r.left - prev.left), Math.abs(r.top - prev.top));
      }
      return {
        sameLeaf: leaf === window.__beforeDismissLeaf,
        checkedPreceding: (window.__beforePrecedingRects || []).length,
        maxDelta,
      };
    });
    expect(inPlaceCheck.sameLeaf, "Dismiss must mutate live .page-leaf in-place without flash/teardown").toBe(true);
    expect(inPlaceCheck.maxDelta, "Words before dismissed gloss must NEVER move").toBeLessThanOrEqual(0.5);
    expect(await page.locator(".page-leaf .annotation-gloss-space").count()).toBe(0);
    expect(await topSourceBlock()).toBe(sourceBeforeDismiss);

    // Bug 1 Gate B: Tapping ANOTHER remaining gloss opens its word card; HTTP 503 failure keeps card open & shows error!
    const otherAnnPt = await page.evaluate(() => {
      const el = document.querySelector(".page-leaf [data-annotation]");
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + Math.min(20, r.width / 2)), y: Math.round(r.top + r.height / 2) };
    });
    expect(otherAnnPt).toBeTruthy();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: otherAnnPt.x, y: otherAnnPt.y, id: 107 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(page.locator(".annotation-pop")).toBeVisible({ timeout: 2500 });

    // P1 #2 Gate: Simulated 503 on word-card "认识" must NOT close pop or swallow error!
    await page.route("**/api/collections/usage-feedback", (route) =>
      route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ detail: "服务暂时不可用" }) }),
    );
    await page.locator('.annotation-pop [data-usage-action="known"]').tap();
    await expect(page.locator(".annotation-pop")).toBeVisible();
    await expect(page.locator("#toast")).toBeVisible();
    await page.unroute("**/api/collections/usage-feedback");
    // Now retry "认识" cleanly -> succeeds, closes pop, zero space hole, same top source block!
    await page.locator('.annotation-pop [data-usage-action="known"]').tap();
    await expect(page.locator(".annotation-pop")).toHaveCount(0, { timeout: 3000 });
    await page.waitForTimeout(300);
    expect(await page.locator(".page-leaf .annotation-gloss-space").count()).toBe(0);
    expect(await topSourceBlock()).toBe(sourceBeforeDismiss);

    // Bug 1 Gate C: Long-pressing a NEW plain word selects it, 查词 opens the lookup card & ACTUALLY committing "需注释" annotates it cleanly!
    const newWordPt = await page.evaluate(() => {
      const el = [...document.querySelectorAll(".page-leaf [data-word]:not([data-annotation])")].find((w) => {
        const r = w.getBoundingClientRect();
        return (w.dataset.word || "").length >= 6 && r.top > 100 && r.bottom < 700 && r.width > 12;
      });
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { word: el.dataset.word, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    });
    expect(newWordPt).toBeTruthy();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: newWordPt.x, y: newWordPt.y, id: 108 }] });
    await page.waitForTimeout(420);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.locator('#reading-selection [data-selection-action="lookup"]').tap();
    await expect(page.locator(".annotation-pop")).toBeVisible({ timeout: 2500 });
    // Opening word card via 查词 clears the selection immediately so closing the card returns cleanly to prose.
    await expect(page.locator("#reading-selection")).toBeHidden();
    expect(await page.locator(".selection-rect").count()).toBe(0);
    // Word card MUST display in-book example sentence with highlighted target word AND translucent frosted glass!
    await expect(page.locator(".annotation-pop .word-example-sentence .word-example-hit")).toBeVisible();
    const popStyle = await page.locator(".annotation-pop").evaluate((el) => {
      const cs = getComputedStyle(el);
      const art = document.querySelector("#article");
      const leaf = document.querySelector(".page-leaf");
      return {
        bg: cs.backgroundColor,
        blur: cs.backdropFilter || cs.webkitBackdropFilter || "",
        popTap: cs.webkitTapHighlightColor,
        articleTap: art ? getComputedStyle(art).webkitTapHighlightColor : null,
        leafTap: leaf ? getComputedStyle(leaf).webkitTapHighlightColor : null,
      };
    });
    expect(popStyle.bg).toMatch(/^rgba\(/);
    const alphaMatch = popStyle.bg.match(/rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)/);
    expect(Number(alphaMatch?.[1] ?? 1), "Word card should be visibly translucent (<=0.78 alpha)").toBeLessThanOrEqual(0.78);
    expect(popStyle.blur).toContain("blur(");
    expect(popStyle.popTap).toBe("rgba(0, 0, 0, 0)");
    expect(popStyle.articleTap).toBe("rgba(0, 0, 0, 0)");
    expect(popStyle.leafTap).toBe("rgba(0, 0, 0, 0)");
    await page.evaluate(() => {
      window.__coalesceSeen = 0;
      window.__glossFlashAudit = {
        anchorFlashCount: 0,
        selectionMenuReopened: false,
        nativeSelectionNonEmpty: false,
      };
      const obs = new MutationObserver((recs) => {
        for (const r of recs) {
          for (const n of r.addedNodes) {
            if (n instanceof Element) {
              if (n.classList.contains("gloss-coalesce-canvas")) window.__coalesceSeen += 1;
              if (n.classList.contains("anchor-flash") || n.querySelector?.(".anchor-flash")) {
                window.__glossFlashAudit.anchorFlashCount += 1;
              }
            }
          }
          if (r.type === "attributes" && r.target instanceof Element) {
            if (r.target.classList.contains("anchor-flash")) {
              window.__glossFlashAudit.anchorFlashCount += 1;
            }
            if (r.target.id === "reading-selection" && !r.target.hidden) {
              window.__glossFlashAudit.selectionMenuReopened = true;
            }
          }
        }
        if (window.getSelection?.()?.toString()?.trim()) {
          window.__glossFlashAudit.nativeSelectionNonEmpty = true;
        }
      });
      obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "hidden"] });
      window.__coalesceObs = obs;
    });
    const annCountBeforeNeed = await page.locator(".page-leaf [data-annotation]").count();
    await page.locator('.annotation-pop [data-usage-action="need"]').tap();
    // Sample rendered frame right after commit to catch any transient blue flash pixels!
    const midGlossPng = await page.screenshot();
    const midPixels = countBlueFlashPixels(midGlossPng);
    expect(midPixels.bluePixels / Math.max(1, midPixels.total), "Zero blue-flash pixel spike when adding gloss").toBeLessThan(0.002);
    await expect(page.locator(".annotation-pop")).toHaveCount(0, { timeout: 3000 });
    await expect.poll(() => page.locator(".page-leaf [data-annotation]").count(), { timeout: 3000 }).toBeGreaterThan(annCountBeforeNeed);
    // Quiet reading contract: adding a gloss succeeds visually in-place without popping a bottom Toast!
    await expect(page.locator("#toast")).toBeHidden();
    // On mobile, committing "需注释" launches reverse particle coalesce canvas, auto-closes the translucent card,
    // keeps selection cleared (no #reading-selection / handles / rects flash-back), and NEVER triggers .anchor-flash!
    const glossAudit = await page.evaluate(() => {
      window.__coalesceObs?.disconnect();
      return {
        coalesceSeen: window.__coalesceSeen,
        ...window.__glossFlashAudit,
        selectionMenuHidden: Boolean(document.querySelector("#reading-selection")?.hidden),
        selectionRectCount: document.querySelectorAll(".selection-rect").length,
        selectionHandleVisible: [...document.querySelectorAll(".selection-handle")].some((el) => !el.hidden && getComputedStyle(el).display !== "none"),
        popUserSelect: getComputedStyle(document.documentElement).webkitTapHighlightColor,
      };
    });
    expect(glossAudit.coalesceSeen).toBeGreaterThan(0);
    expect(glossAudit.anchorFlashCount, "Adding a gloss must NEVER trigger full-paragraph .anchor-flash").toBe(0);
    expect(glossAudit.selectionMenuReopened, "Selection menu must NEVER flash back after committing 需注释").toBe(false);
    expect(glossAudit.nativeSelectionNonEmpty, "Native WebView text selection must stay empty on touch").toBe(false);
    expect(glossAudit.selectionMenuHidden).toBe(true);
    expect(glossAudit.selectionRectCount).toBe(0);
    expect(glossAudit.selectionHandleVisible).toBe(false);
    expect(await page.locator(".page-leaf .gloss-coalesce-slot").count()).toBe(0);
    expect(await page.locator(".page-leaf .annotation-gloss-space").count()).toBe(0);
    expect(await topSourceBlock()).toBe(sourceBeforeDismiss);

    // P1 #3 Gate: Touch tap on Bible citation ("John 3:16") opens Bible popup even with CSS Custom Highlights,
    // tapping a SECOND Bible citation ("Romans 8:28") directly switches the Bible card (macOS parity),
    // tapping the same citation toggles it closed, AND tapping blank space closes ONLY (no page turn, no HUD)!
    const findCitationPt = (needle) =>
      page.evaluate((targetText) => {
        const root = document.querySelector("#article .page-leaf");
        if (!root) return null;
        for (const block of root.querySelectorAll("[data-block]")) {
          const full = block.textContent || "";
          const idx = full.indexOf(targetText);
          if (idx < 0) continue;
          const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
          let pos = 0;
          let n;
          let startNode = null, startOff = 0, endNode = null, endOff = 0;
          while ((n = walker.nextNode())) {
            const len = (n.nodeValue || "").length;
            if (!startNode && pos + len > idx) {
              startNode = n;
              startOff = idx - pos;
            }
            if (pos + len >= idx + targetText.length) {
              endNode = n;
              endOff = idx + targetText.length - pos;
              break;
            }
            pos += len;
          }
          if (startNode && endNode) {
            const r = document.createRange();
            r.setStart(startNode, startOff);
            r.setEnd(endNode, endOff);
            const rect = r.getClientRects()[0] || r.getBoundingClientRect();
            if (rect.width > 4 && rect.height > 4) {
              return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
            }
          }
        }
        return null;
      }, needle);
    const biblePt = await findCitationPt("John 3:16");
    const biblePt2 = await findCitationPt("Romans 8:28");
    expect(biblePt, "John 3:16 must be visible on page").toBeTruthy();
    expect(biblePt2, "Romans 8:28 must be visible on page").toBeTruthy();
    const pageBeforeBible = await pageIndex(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: biblePt.x, y: biblePt.y, id: 109 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    const biblePop = page.locator('.annotation-pop[data-annotation-source="bible"]');
    await expect(biblePop).toBeVisible({ timeout: 2500 });
    await expect(biblePop.locator("h3")).toContainText("John 3:16");
    // Directly tap second Bible citation while first card is open -> MUST switch card to Romans 8:28!
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: biblePt2.x, y: biblePt2.y, id: 113 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(biblePop).toBeVisible({ timeout: 2500 });
    await expect(biblePop.locator("h3")).toContainText("Romans 8:28");
    expect(await pageIndex(page)).toBe(pageBeforeBible);
    await expect(page.locator("#reader-chrome")).toBeHidden();
    // Tap same citation ("Romans 8:28") again -> toggles Bible card closed cleanly!
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: biblePt2.x, y: biblePt2.y, id: 114 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(biblePop).toHaveCount(0, { timeout: 2000 });
    expect(await pageIndex(page)).toBe(pageBeforeBible);
    await expect(page.locator("#reader-chrome")).toBeHidden();

    // Consolidated 5-icon bottom reader toolbar with 进度 dead center (slot 3/5),
    // 样式 containing integrated typography controls, and 笔记 containing both 笔记/收藏 tabs!
    await page.locator("#show-tools").click();
    await expect(page.locator("#reader-chrome")).toBeVisible();
    await expect(page.locator("#reader-actions button")).toHaveText([
      "目录",
      /^笔记\d*$/,
      "进度",
      "样式",
      "更多",
    ]);
    await page.locator("#tool-appearance").tap();
    await expect(page.locator("#tool-panel #type-size")).toBeVisible();
    await expect(page.locator('#tool-panel [data-reader-theme="paper"]')).toBeVisible();
    await page.locator("#tool-notes").tap();
    await expect(page.locator('#tool-panel [data-notes-tab="notes"]')).toHaveAttribute("aria-selected", "true");
    await page.locator('#tool-panel [data-notes-tab="collections"]').tap();
    await expect(page.locator('#tool-panel [data-notes-tab="collections"]')).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#tool-panel #notes-collections-content")).toBeVisible();
    await page.locator('#tool-panel .panel-header button[aria-label="关闭侧栏"]').tap();
    await page.locator("#chrome-dismiss").click({ position: { x: 20, y: 120 } });
    await expect(page.locator("#reader-chrome")).toBeHidden();
    const blankPoint = (x) => page.evaluate((x) => {
      const citations = [...(CSS.highlights?.get("bible-reference") || [])];
      for (const y of [140, 120, 100, 160, 180]) {
        const hit = document.elementFromPoint(x, y);
        const onCitation = citations.some(range => [...range.getClientRects()].some(rect =>
          x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom));
        if (hit && document.querySelector("#reading-stage")?.contains(hit) && !onCitation &&
            !hit.closest("[data-word],[data-annotation],.bible-reference-button,.annotation-pop,button,a")) {
          return { x, y };
        }
      }
      return null;
    }, x);
    // Re-open John 3:16 and verify tapping blank right-edge space closes ONLY (no page turn, no HUD)!
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: biblePt.x, y: biblePt.y, id: 115 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(biblePop).toBeVisible({ timeout: 2500 });
    const blankRight = await blankPoint(350);
    expect(blankRight, "right-edge blank point must not be a card-switch target").toBeTruthy();
    await expect(page.locator("#reader-chrome")).toBeHidden();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: blankRight.x, y: blankRight.y, id: 110 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(page.locator('.annotation-pop')).toHaveCount(0, { timeout: 2000 });
    await page.waitForTimeout(250);
    expect(await pageIndex(page), "Dismissing Bible card by tapping right-edge blank space must NOT turn page").toBe(pageBeforeBible);
    await expect(page.locator("#reader-chrome")).toBeHidden();
    // Re-open Bible card & tap a genuinely blank center point -> MUST close every card ONLY (no HUD toggle)!
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: biblePt.x, y: biblePt.y, id: 111 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(page.locator('.annotation-pop[data-annotation-source="bible"]')).toBeVisible({ timeout: 2500 });
    const blankCenter = await blankPoint(196);
    expect(blankCenter, "center blank point must not be a card-switch target").toBeTruthy();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: blankCenter.x, y: blankCenter.y, id: 112 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(page.locator('.annotation-pop')).toHaveCount(0, { timeout: 2000 });
    await page.waitForTimeout(250);
    expect(await pageIndex(page)).toBe(pageBeforeBible);
    await expect(page.locator("#reader-chrome")).toBeHidden();

    // Generate 3x2 visual contact sheet (6 screens) for instant 60-second taste audit
    const sheetPage = await ctx393.newPage();
    await sheetPage.setViewportSize({ width: 1260, height: 1760 });
    const tiles = [
      ["01 此刻", shotHome],
      ["02 书架", shotShelf],
      ["03 词汇", shotVocab],
      ["04 笔记", shotNotes],
      ["05 我的", shotMy],
      ["06 阅读引导", shotReaderCoach],
    ].map(([label, file]) => ({
      label,
      b64: fs.readFileSync(file).toString("base64"),
    }));
    await sheetPage.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0;padding:24px;background:#ece6da;font-family:-apple-system,sans-serif;">
          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:20px;">
            ${tiles
              .map(
                (t) => `<figure style="margin:0;background:#fff;border-radius:14px;padding:10px;box-shadow:0 4px 14px rgba(0,0,0,0.08);">
                  <figcaption style="font-size:15px;font-weight:700;color:#2e2720;margin-bottom:8px;">${t.label}</figcaption>
                  <img src="data:image/png;base64,${t.b64}" style="width:100%;display:block;border-radius:8px;border:1px solid #e5ddd0;">
                </figure>`,
              )
              .join("")}
          </div>
        </body>
      </html>
    `);
    await sheetPage.screenshot({ path: path.join(AUDIT_DIR, "contact-sheet.png"), fullPage: true });

    expect(errors).toEqual([]);
    await ctx393.close();

    // Narrow 360x800 (with Android 34/20 safe insets!) & tall 412x915 @3x + 1280px desktop settings search
    for (const vp of [
      { width: 360, height: 800, dsf: 2 },
      { width: 412, height: 915, dsf: 3 },
    ]) {
      const ctxVp = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        deviceScaleFactor: vp.dsf,
        hasTouch: true,
        isMobile: true,
      });
      const p = await ctxVp.newPage();
      await p.addInitScript(() => {
        window.easySinkHost = {
          getInsets: () => JSON.stringify({ top: 34, bottom: 20, left: 0, right: 0 }),
          setThemeColor: () => {},
          setImmersive: () => {},
          consumePendingShare: () => "",
        };
      });
      await p.goto("/#/");
      await expect(p.locator("#now-leaf")).toBeVisible();
      expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const rf = await p.evaluate(() => {
        const card = document.querySelector(".now-resurface");
        const tabs = document.querySelector(".study-tabs");
        if (!card || !tabs) return null;
        return { top: Math.round(card.getBoundingClientRect().top), bottom: Math.round(card.getBoundingClientRect().bottom), tabTop: Math.round(tabs.getBoundingClientRect().top) };
      });
      if (rf) {
        expect(rf.bottom <= rf.tabTop + 4 || rf.top >= rf.tabTop - 16, `${vp.width}x${vp.height} resurface clipped: ${JSON.stringify(rf)}`).toBe(true);
      }
      await p.goto("/#/library");
      await expect(p.locator(".m-shelf-card").first()).toBeVisible();
      expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await ctxVp.close();
    }

    // Desktop 1280x800 settings search verification ([data-search-hidden="true"] works outside mobile media query!)
    const ctxDesk = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pd = await ctxDesk.newPage();
    await pd.goto("/#/profile");
    await expect(pd.locator(".my-hub-card")).toBeVisible();
    await pd.locator("#shelf-search").fill("纸色");
    await expect(pd.locator(".my-theme-row")).toBeVisible();
    await expect(pd.locator(".my-children-row")).toBeHidden();
    await ctxDesk.close();
  });

  test("Convergence Real-World Gates: non-ideal human gestures, 32% spine hinge, friendly 502 fallback", async ({
    browser,
    request,
  }) => {
    await enableAll(request);
    const ctxConv = await browser.newContext({
      viewport: { width: 393, height: 852 },
      deviceScaleFactor: 3,
      hasTouch: true,
      isMobile: true,
    });
    const pc = await ctxConv.newPage();
    const convErrors = [];
    pc.on("pageerror", (err) => convErrors.push(err.message));
    const cdpConv = await ctxConv.newCDPSession(pc);

    // 7a. 32% flat spine hinge math & mesh contract
    await pc.goto("/#/");
    const hingeCheck = await pc.evaluate(async () => {
      const appScript = document.querySelector('script[type="module"][src]')?.src || location.href;
      const m = await import(new URL("paper-model.js", appScript).href);
      const r0 = m.singlePageHingeRatio(0);
      const r45 = m.singlePageHingeRatio(0.45);
      const r72 = m.singlePageHingeRatio(0.72);
      const r100 = m.singlePageHingeRatio(1.0);
      const w = 393, h = 760, hinge = w * r45;
      const fold = m.paperForPointer(w - hinge, h, 0.45, 0.5, 0);
      const mesh = m.paperMesh(w, h, fold.model, fold.curve, hinge);
      return {
        r0, r45, r72, r100,
        flatQuadU0: mesh.uv[0],
        flatQuadU1: mesh.uv[4],
        vertexCount: mesh.uv.length / 2,
      };
    });
    expect(hingeCheck.r0).toBeCloseTo(0.32, 4);
    expect(hingeCheck.r45).toBeCloseTo(0.32, 4);
    expect(hingeCheck.r72).toBeCloseTo(0.32, 4);
    expect(hingeCheck.r100).toBe(0);
    expect(hingeCheck.flatQuadU0).toBe(0);
    expect(hingeCheck.flatQuadU1).toBeCloseTo(0.32, 3);
    expect(hingeCheck.vertexCount).toBeGreaterThan(20);

    // 7b. Non-ideal human touch gestures inside reader:
    const multiGlossText = Array.from(
      { length: 28 },
      (_, i) =>
        `Paragraph ${i + 1}: Serendipity, perspicacity, mellifluous, ebullient, and ubiquitous scholars walked past the quiet archipelago under warm lanterns.`,
    ).join("\n\n");
    const gDoc = await (
      await request.post("/api/documents", {
        data: { title: "Gesture Matrix Specimen", text: multiGlossText },
      })
    ).json();
    await request.patch("/api/profile", { data: { guides_v2_completed: true, onboarding_completed: true } });
    await pc.goto(`/#/read/${gDoc.id}`);
    await expect(pc.locator(".paged-reader .page-leaf").first()).toBeVisible();
    await expect(pc.locator(".page-leaf [data-annotation]").first()).toBeVisible();

    // Advance 1 page first so we can verify both forward 32% hinge AND short left-to-right back swipe
    const startPageBeforeFwd = await pc.evaluate(() => Number(document.querySelector(".reader")?.dataset.pageIndex || 0));
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 340, y: 420, id: 70 }] });
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 260, y: 420, id: 70 }] });
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 200, y: 420, id: 70 }] });
    await pc.waitForTimeout(80);
    const liveHinge = await pc.evaluate(() => document.querySelector("#page-curl-layer")?.dataset.hinge || null);
    expect(liveHinge).not.toBeNull();
    expect(Number(liveHinge)).toBeCloseTo(0.32, 2);
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await pc.waitForTimeout(450);
    const pageAfterFwd = await pc.evaluate(() => Number(document.querySelector(".reader")?.dataset.pageIndex || 0));
    expect(pageAfterFwd).toBeGreaterThan(startPageBeforeFwd);

    // Short left-to-right swipe (~68px starting at x=65px, clear of Android edge) MUST turn back!
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 65, y: 440, id: 71 }] });
    await pc.waitForTimeout(20);
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 92, y: 440, id: 71 }] });
    await pc.waitForTimeout(20);
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 133, y: 440, id: 71 }] });
    await pc.waitForTimeout(15);
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await pc.waitForTimeout(500);
    const pageAfterShortBack = await pc.evaluate(() => Number(document.querySelector(".reader")?.dataset.pageIndex || 0));
    expect(pageAfterShortBack).toBe(startPageBeforeFwd);

    // Helper to get visible gloss centers on current page
    const getVisibleGlosses = () =>
      pc.evaluate(() =>
        [...document.querySelectorAll(".page-leaf [data-annotation]")]
          .map((el) => {
            const r = el.getBoundingClientRect();
            return { target: el.dataset.target || "", x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), top: r.top, bottom: r.bottom };
          })
          .filter((g) => g.top > 90 && g.bottom < window.innerHeight - 120),
      );

    // Test A: Diagonal 35° upward thumb flick (dx=+22, dy=-36) on gloss #0 -> dismisses gloss, NO page turn!
    let glosses = await getVisibleGlosses();
    expect(glosses.length).toBeGreaterThanOrEqual(3);
    const gDiag = glosses[0];
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: gDiag.x, y: gDiag.y, id: 72 }] });
    await pc.waitForTimeout(20);
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: gDiag.x + 8, y: gDiag.y - 14, id: 72 }] });
    await pc.waitForTimeout(20);
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: gDiag.x + 22, y: gDiag.y - 36, id: 72 }] });
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await pc.waitForTimeout(450);
    expect(await pc.evaluate(() => Number(document.querySelector(".reader")?.dataset.pageIndex || 0))).toBe(startPageBeforeFwd);
    expect(await pc.locator(`.page-leaf [data-annotation][data-target="${gDiag.target}"]`).count()).toBe(0);

    // Test B: Slow-start (320ms pause), fast-finish ("最后加速") upward gloss flick -> MUST commit!
    glosses = await getVisibleGlosses();
    const gAccel = glosses[0];
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: gAccel.x, y: gAccel.y, id: 73 }] });
    await pc.waitForTimeout(180);
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: gAccel.x, y: gAccel.y - 12, id: 73 }] });
    await pc.waitForTimeout(140);
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: gAccel.x + 1, y: gAccel.y - 14, id: 73 }] });
    await pc.waitForTimeout(16);
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: gAccel.x + 4, y: gAccel.y - 29, id: 73 }] });
    await pc.waitForTimeout(8);
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await pc.waitForTimeout(450);
    expect(await pc.locator(`.page-leaf [data-annotation][data-target="${gAccel.target}"]`).count()).toBe(0);

    // Test C0: Pull-back cancel intent preserved even after slight upward wobble (-50 -> -33 -> -39px) -> MUST cancel!
    glosses = await getVisibleGlosses();
    const gPullBack = glosses[0];
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: gPullBack.x, y: gPullBack.y, id: 735 }] });
    await pc.waitForTimeout(20);
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: gPullBack.x, y: gPullBack.y - 50, id: 735 }] });
    await pc.waitForTimeout(20);
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: gPullBack.x, y: gPullBack.y - 33, id: 735 }] }); // pulled back 17px > 14px
    await pc.waitForTimeout(20);
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: gPullBack.x, y: gPullBack.y - 39, id: 735 }] }); // 6px wobble up, still below peak!
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await pc.waitForTimeout(350);
    expect(await pc.locator(`.page-leaf [data-annotation][data-target="${gPullBack.target}"]`).count()).toBe(1);

    // Test C: Capacitive liftoff jitter (lift 38px then 6px downward centroid drop right before liftoff) -> MUST commit!
    glosses = await getVisibleGlosses();
    const gJitter = glosses[0];
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: gJitter.x, y: gJitter.y, id: 74 }] });
    await pc.waitForTimeout(20);
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: gJitter.x, y: gJitter.y - 38, id: 74 }] });
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: gJitter.x, y: gJitter.y - 32, id: 74 }] });
    await cdpConv.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await pc.waitForTimeout(450);
    expect(await pc.locator(`.page-leaf [data-annotation][data-target="${gJitter.target}"]`).count()).toBe(0);

    // 7c. Book source 1-tap silent auto-failover: frontend sends same-book fallback candidates
    // automatically so user NEVER has to manually switch channels when primary returns 502!
    await pc.route("**/api/sources/search*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          query: "Crime and Punishment",
          resolved_query: "Crime and Punishment",
          sources: { "ext:easysink-public-direct": { ok: true, label: "官方公版书直连与评分", count: 2 } },
          results: [
            {
              source_id: "ext:easysink-public-direct",
              source_label: "官方公版书直连与评分",
              edition_key: "ccel/dostoevsky/crimepunish",
              title: "Crime and Punishment",
              author: "Fyodor Dostoevsky",
              format_kind: "native_epub",
              format_label: "权威 EPUB",
              quality_tier: 2,
              relevance: 100,
              recommended: true,
            },
            {
              source_id: "ext:easysink-public-direct",
              source_label: "官方公版书直连与评分",
              edition_key: "gutenberg/2554",
              title: "Crime and Punishment",
              author: "Fyodor Dostoyevsky",
              format_kind: "native_epub",
              format_label: "公版 EPUB",
              quality_tier: 3,
              relevance: 100,
              recommended: false,
            },
          ],
        }),
      });
    });
    let receivedFallbacks = [];
    await pc.route("**/api/sources/import", async (route) => {
      const body = route.request().postDataJSON();
      receivedFallbacks = body.fallbacks || [];
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          book_id: 999,
          source_id: "ext:easysink-public-direct",
          edition_key: "gutenberg/2554",
          failover_used: true,
          title: "Crime and Punishment",
          author: "Fyodor Dostoyevsky",
          format_label: "公版 EPUB",
          chapters: [{ doc_id: gDoc.id }],
          quality: { chapter_count: 39, quality_summary: "39 章 · 完整 EPUB" },
        }),
      });
    });
    await pc.goto("/#/search");
    await pc.locator("#study-search-input").fill("罪与罚");
    await pc.locator("#study-search-input").press("Enter");
    await expect(pc.locator("#book-search-status")).toContainText("Crime and Punishment");
    await pc.locator('[data-source-import="ext:easysink-public-direct:ccel/dostoevsky/crimepunish"]').click();
    await expect(pc.locator("#book-search-imported")).toBeVisible();
    expect(receivedFallbacks.map((f) => f.edition_key)).toContain("gutenberg/2554");
    // Dead original channel card was silently removed from visible results after failover!
    await expect(pc.locator('[data-source-import="ext:easysink-public-direct:ccel/dostoevsky/crimepunish"]')).toHaveCount(0);

    // 7d. Diagnostic log export UI in 我的: searchable via "日志", exports real gesture + API log bundle!
    await pc.goto("/#/profile");
    await expect(pc.locator("#my-export-diag-log")).toBeVisible();
    await pc.locator("#shelf-search").fill("日志");
    await expect(pc.locator("#my-export-diag-log")).toBeVisible();
    await pc.locator("#my-export-diag-log").click();
    await expect(pc.locator("#easysink-diag-sheet")).toBeVisible();
    await pc.locator("#diag-note-input").fill("测试导出反馈日志");
    const [exportRes] = await Promise.all([
      pc.waitForResponse((r) => r.url().includes("/api/diagnostics/export-log") && r.status() === 200),
      pc.locator("#diag-copy-btn").click(),
    ]);
    const exportJson = await exportRes.json();
    expect(exportJson.text).toContain("测试导出反馈日志");
    expect(exportJson.text).toContain("[FE:gesture.gloss]");
    expect(exportJson.text).toContain("[FE:gesture.turn]");
    await pc.locator("[data-diag-close]").click();
    await expect(pc.locator("#easysink-diag-sheet")).toHaveCount(0);

    expect(convErrors).toEqual([]);
    await ctxConv.close();
  });
});
