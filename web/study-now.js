import { $, $$, e, api, busy, local, toast, errorBox } from "./core.js";
import {
  fetchReadingNow,
  fetchProgressExcerpt,
  fetchOpeningExcerpt,
  fetchCatalog,
  jumpToCollection,
  pdfReadingDocument,
  apiOrNotFound,
} from "./study-api.js";
import { mountStudyBook, navigateToReading } from "./study-book-shell.js";
import { renderMiniCover } from "./mini-cover.js";
import { sourceTitle } from "./collections-store.js";
import {
  SNAPSHOT_BLOCKERS,
  contextSentence,
  heroMetadata,
  highlightWordHtml,
  pickPreviewBlocks,
  primaryMeaning,
} from "./ui-labels.js";

function renderPencilBlock(text, startOffset = null) {
  const s = String(text || "");
  if (!s) return "";
  if (typeof startOffset !== "number" || startOffset < 0 || startOffset >= s.length) {
    return e(s);
  }
  // Find sentence bounds around startOffset
  let segStart = startOffset;
  while (segStart > 0 && !/[.!?。！？]\s/.test(s.slice(segStart - 2, segStart))) {
    segStart--;
  }
  let segEnd = startOffset;
  while (segEnd < s.length && !/[.!?。！？]/.test(s[segEnd])) {
    segEnd++;
  }
  if (segEnd < s.length) segEnd++;
  const before = s.slice(0, segStart);
  const target = s.slice(segStart, segEnd);
  const after = s.slice(segEnd);
  return `${e(before)}<span class="now-pencil-sentence">${e(target)}</span>${e(after)}`;
}

function renderExcerptHtml(item, excerpt) {
  const blocks = Array.isArray(excerpt?.blocks) ? excerpt.blocks : [];
  const resume = excerpt?.resume || null;
  const subtitle = sourceTitle(
    item.title,
    item.chapter_title || (item.chapter_index != null ? `Chapter ${item.chapter_index + 1}` : ""),
  );

  // Keep the resume paragraph on the page: the excerpt is clipped at the
  // bottom, so start at most two paragraphs before it.
  const resumeIdx = resume ? blocks.findIndex((b) => b.id === resume.block_id) : -1;
  const first = Math.max(0, resumeIdx - 2);
  const visible = blocks.slice(first, first + 4);
  const paragraphs = visible.length
    ? visible
        .map((b, idx) => {
          if (resume && b.id === resume.block_id) {
            return `<p>${renderPencilBlock(b.text, resume.start)}</p>`;
          }
          if (!resume && idx === Math.min(visible.length - 1, 2) && (item.scroll_ratio || 0) > 0) {
            return `<p>${renderPencilBlock(b.text, 0)}</p>`;
          }
          return `<p>${e(b.text)}</p>`;
        })
        .join("")
    : '<p class="study-muted">打开本书开始阅读。</p>';

  return `
    <div class="study-page-kicker">此刻</div>
    <div class="now-meta-title">${e(subtitle)}</div>
    <div class="now-excerpt-surface" data-open-doc="${e(item.doc_id)}" role="button" tabindex="0" aria-label="继续阅读 ${e(item.title)}">
      <div class="now-excerpt-body">${paragraphs}</div>
      <div class="now-continue-footer">
        <button type="button" class="now-continue-link" data-open-doc="${e(item.doc_id)}">继续阅读 →</button>
      </div>
    </div>`;
}

// Phone home (v1.5.3 掌上之书): one upright leaf shows the paragraph being
// read now; tapping it opens the reader directly, without a confirmation stop.
// The desktop spread keeps the two-page excerpt above untouched.
function isPhoneWidth() {
  return window.matchMedia?.("(max-width: 959px)")?.matches ?? false;
}

function renderPhoneLeafHtml(item, excerpt) {
  const hasProgress = Boolean(item.has_progress);
  const meta = heroMetadata(item, { hasProgress });
  const rawBlocks = Array.isArray(excerpt?.blocks) ? excerpt.blocks : [];
  const resume = hasProgress ? (excerpt?.resume || null) : null;
  let visible = [];
  if (resume) {
    const resumeIdx = rawBlocks.findIndex((b) => b.id === resume.block_id);
    const first = Math.max(0, resumeIdx);
    visible = rawBlocks.slice(first, first + 2);
  } else {
    visible = pickPreviewBlocks(rawBlocks, {
      title: item.title,
      author: item.author || "",
      maxBlocks: 2,
      maxChars: 340,
    });
  }
  const paragraphs = visible.length
    ? visible.map((b) => `<p>${e(b.text)}</p>`).join("")
    : item.snippet
      ? `<p>${e(item.snippet)}</p>`
      : "";
  return `
    <div class="now-leaf" id="now-leaf" data-open-doc="${e(item.doc_id)}" role="button" tabindex="0" aria-label="${e(meta.kicker)} ${e(item.title)}">
      <span class="now-leaf-bookmark" aria-hidden="true"></span>
      <div class="now-leaf-head">
        <span class="now-leaf-kicker">${e(meta.kicker)}</span>
      </div>
      <div class="now-leaf-title">${e(item.title)}</div>
      ${meta.subtitle ? `<div class="now-leaf-sub">${e(meta.subtitle)}</div>` : ""}
      ${paragraphs ? `<div class="now-leaf-rule" aria-hidden="true"></div><div class="now-leaf-body">${paragraphs}</div>` : ""}
      <div class="now-leaf-foot">
        ${meta.showBar ? `<span class="now-leaf-bar" aria-hidden="true"><i style="width:${meta.percent}%"></i></span>` : ""}
        ${meta.progressText ? `<span class="now-leaf-progress-label">${e(meta.progressText)}</span>` : ""}
        <span class="now-leaf-open">${e(meta.ctaLabel)}</span>
      </div>
    </div>`;
}

function truncateAtWord(text, maxChars = 112) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  const slice = clean.slice(0, maxChars - 1);
  if (clean[slice.length] === " ") return `${slice.trimEnd()}…`;
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace > Math.floor(maxChars * 0.45)) {
    return `${slice.slice(0, lastSpace).trimEnd()}…`;
  }
  return `${slice.trimEnd()}…`;
}

function formatCollectedAge(createdAt) {
  const ms = Date.parse(createdAt || "");
  if (!Number.isFinite(ms)) return "";
  const days = Math.max(0, Math.floor((Date.now() - ms) / (24 * 3600 * 1000)));
  if (days === 0) return "今天收藏";
  if (days === 1) return "昨天收藏";
  if (days < 30) return `${days} 天前收藏`;
  return `${Math.floor(days / 30)} 个月前收藏`;
}

function renderPhoneResurfaceHtml(resurface, error = null, { showEmpty = false } = {}) {
  if (error) {
    return `
    <section class="now-resurface" aria-label="再次遇见">
      <div class="now-resurface-head">
        <span class="now-resurface-badge">再次遇见</span>
      </div>
      ${errorBox(error)}
    </section>`;
  }
  if (!resurface?.enabled || !resurface?.item) {
    if (!showEmpty) return "";
    return `
    <section class="now-resurface is-empty" aria-label="再次遇见">
      <div class="now-resurface-head">
        <span class="now-resurface-badge">再次遇见</span>
      </div>
      <p class="now-resurface-empty study-muted">${e(resurface?.reason || "暂没有更多可重温的收藏。")}</p>
    </section>`;
  }
  const item = resurface.item;
  const source = sourceTitle(item.book_title, item.title);
  const isWord = item.kind === "word";
  const meaning = isWord ? primaryMeaning(item) : null;
  const sentence = isWord ? truncateAtWord(contextSentence(item), 130) : truncateAtWord(item.quote, 130);
  const age = isWord ? formatCollectedAge(item.created_at) : "你划过的一句";
  const moreHref = isWord ? "#/vocabulary" : "#/notes";
  const moreLabel = isWord ? "查看词汇" : "查看笔记";

  const bodyHtml = isWord
    ? `<div class="now-resurface-wordline">
        <strong class="now-resurface-word">${e(item.quote)}</strong>
        ${meaning ? `<span class="now-resurface-meaning">${e(meaning.text)}</span>` : ""}
      </div>
      ${sentence && sentence.toLowerCase() !== String(item.quote || "").trim().toLowerCase()
        ? `<blockquote class="now-resurface-quote" data-resurface-jump="${e(item.id)}" role="button" tabindex="0"><span class="now-resurface-clamp">${highlightWordHtml(sentence, item.quote, e)}</span></blockquote>`
        : ""}`
    : `<blockquote class="now-resurface-quote" data-resurface-jump="${e(item.id)}" role="button" tabindex="0"><span class="now-resurface-clamp">“${e(sentence)}”</span></blockquote>
      ${item.my_meaning ? `<p class="now-resurface-note">你写道：${e(truncateAtWord(item.my_meaning, 64))}</p>` : ""}`;

  return `
    <section class="now-resurface is-phone-card" aria-label="再次遇见">
      <div class="now-resurface-head">
        <span class="now-resurface-badge">再次遇见</span>
        ${age ? `<small class="now-resurface-age">${e(age)}</small>` : ""}
        <span class="now-resurface-actions">
          <button type="button" class="text-button" data-resurface-next>换一条</button>
          <details class="m-more-menu now-resurface-menu">
            <summary class="m-chip-btn now-resurface-more-btn" aria-label="更多重温选项">⋯</summary>
            <div class="m-more-popover">
              <button type="button" class="m-more-item" data-resurface-snooze="${e(item.id)}">30 天内不再提醒</button>
              <a class="m-more-item" href="${moreHref}">${moreLabel}</a>
            </div>
          </details>
        </span>
      </div>
      <div class="now-resurface-body" data-resurface-jump="${e(item.id)}" role="button" tabindex="0">
        ${bodyHtml}
      </div>
      <div class="now-resurface-foot">
        <span class="now-resurface-source">${e(source)}</span>
        <button type="button" class="text-button now-resurface-jump" data-resurface-jump="${e(item.id)}">回原文 ›</button>
      </div>
    </section>`;
}

function renderResurfaceHtml(resurface, error = null, { showEmpty = false } = {}) {
  if (isPhoneWidth()) {
    return renderPhoneResurfaceHtml(resurface, error, { showEmpty });
  }
  if (error) {
    return `
    <section class="now-resurface" aria-label="再次遇见">
      <div class="now-resurface-head">
        <span>再次遇见</span>
      </div>
      ${errorBox(error)}
    </section>`;
  }
  if (!resurface?.enabled || !resurface?.item) {
    if (!showEmpty) return "";
    return `
    <section class="now-resurface is-empty" aria-label="再次遇见">
      <div class="now-resurface-head">
        <span>再次遇见</span>
      </div>
      <p class="now-resurface-empty study-muted">${e(resurface?.reason || "暂没有更多可重温的收藏。")}</p>
    </section>`;
  }
  const item = resurface.item;
  const source = sourceTitle(item.book_title, item.title);
  const quoteText = truncateAtWord(item.quote, 112);
  return `
    <section class="now-resurface" aria-label="再次遇见">
      <div class="now-resurface-head">
        <span class="now-resurface-badge">再次遇见</span>
        <small>${resurface.interval_days > 1 ? `每 ${e(resurface.interval_days)} 天` : "每天"}重温一条收藏</small>
        <span class="now-resurface-actions">
          <button type="button" class="text-button" data-resurface-snooze="${e(item.id)}">暂不重温</button>
          <button type="button" class="text-button" data-resurface-next>换一条</button>
          ${item.kind === "word"
            ? '<a href="#/vocabulary" class="study-muted">查看词汇</a>'
            : '<a href="#/notes" class="study-muted">查看批注</a>'}
        </span>
      </div>
      <blockquote class="now-resurface-quote" data-resurface-jump="${e(item.id)}" role="button" tabindex="0" title="${e(item.quote)}">“${e(quoteText)}”</blockquote>
      <div class="now-resurface-foot">
        <button type="button" class="text-button now-resurface-jump" data-resurface-jump="${e(item.id)}">回原文 →</button>
        <span class="now-resurface-source">${source ? `— ${e(source)}` : ""}</span>
      </div>
    </section>`;
}

let activeSnapshotTimer = 0;
function cancelPendingAndroidSnapshot() {
  if (activeSnapshotTimer) {
    clearTimeout(activeSnapshotTimer);
    activeSnapshotTimer = 0;
  }
}

function scheduleAndroidHomeSnapshot(scope, docId = "") {
  cancelPendingAndroidSnapshot();
  if (!isPhoneWidth() || typeof window.easySinkHost?.captureHomeSnapshot !== "function") return;
  activeSnapshotTimer = setTimeout(() => {
    activeSnapshotTimer = 0;
    if (scope?.signal?.aborted) return;
    const h = location.hash || "";
    if (h && h !== "#" && h !== "#/" && h !== "#/history") return;
    if (document.querySelector(SNAPSHOT_BLOCKERS)) return;
    const theme = document.documentElement.dataset.theme || "paper";
    window.easySinkHost.captureHomeSnapshot(String(docId || ""), theme);
  }, 550);
  scope?.cleanup?.(cancelPendingAndroidSnapshot);
}

function renderEmptyFrontispiece(ctx, scope, docs) {
  mountStudyBook(ctx, {
    activeTab: "now",
    bookClass: "study-book-empty",
    leftHtml: `
      <section class="welcome study-empty-left">
        <div class="study-page-kicker">扉页</div>
        <div class="study-empty-epigraph">
          <h2>好的阅读体验，<br>是忘记自己在读英文。</h2>
          <p class="study-empty-sample">Curiosity is a quiet form of <span class="sample-word">courage<span class="sample-gloss">勇气</span></span>.</p>
          <p class="study-muted">英文在前，理解就在旁边。</p>
        </div>
      </section>`,
    rightHtml: `
      <div class="study-empty-right">
        <p class="study-empty-invite">这本书房还空着。</p>
        <button type="button" class="study-plate-button" id="welcome-import">＋ 放进第一本书</button>
        <a class="study-empty-discover" href="#/search?from=discover">发现 · 逛逛公版精排书库 →</a>
        <div class="study-empty-links">
          <button type="button" class="text-button" id="try-sample">体验示例文章 →</button>
          <button type="button" class="text-button" id="try-grammar-sample">体验长难句 →</button>
        </div>
      </div>`,
    ariaLabel: "空书房扉页",
  });

  scope.on($("#welcome-import", ctx.root), "click", () => ctx.importText());
  scope.on($("#try-sample", ctx.root), "click", (ev) =>
    busy(
      ev.currentTarget,
      async () => {
        const sample = await fetch("/static/sample.txt", { signal: scope.signal }).then((r) =>
          r.text(),
        );
        const doc = await api("/documents", {
          method: "POST",
          body: { title: "The quiet art of paying attention", text: sample },
          signal: scope.signal,
        });
        if (!scope.signal.aborted) ctx.navigate(`#/read/${doc.id}`);
      },
      "正在准备…",
    ).catch((err) => {
      if (err?.name !== "AbortError") toast(err.message, { error: true });
    }),
  );
  scope.on($("#try-grammar-sample", ctx.root), "click", (ev) =>
    busy(
      ev.currentTarget,
      async () => {
        const title = "在关系中理解知识 · 长难句体验";
        const existing = (docs || []).find((d) => d.title === title);
        if (existing) {
          ctx.navigate(`#/read/${existing.id}`);
          return;
        }
        const text = await fetch("/static/grammar-sample.txt", { signal: scope.signal }).then(
          (r) => r.text(),
        );
        const value = await api("/documents", {
          method: "POST",
          body: { title, text },
          signal: scope.signal,
        });
        if (!scope.signal.aborted) ctx.navigate(`#/read/${value.id}`);
      },
      "正在打开…",
    ).catch((err) => {
      if (err?.name !== "AbortError") toast(err.message, { error: true });
    }),
  );
}

function rowProgressLabel(item) {
  if (item.item_type === "book" && item.chapter_index != null && item.chapter_count) {
    return `第 ${item.chapter_index + 1} / ${item.chapter_count} 章`;
  }
  if (typeof item.book_percent === "number" && item.book_percent > 0) {
    return `${item.book_percent}%`;
  }
  return item.has_progress ? "刚开始" : "";
}

async function optionalApi(path, { signal }, fallbackValue) {
  const res = await apiOrNotFound(path, { signal });
  return res.status === 404 ? fallbackValue : res.data;
}

async function loadResurface(signal) {
  try {
    return {
      value: await optionalApi("/collections/resurface", { signal }, null),
      error: null,
    };
  } catch (err) {
    if (err?.name === "AbortError" || signal.aborted) throw err;
    return { value: null, error: err };
  }
}

function renderReadingRow(item, { phone = false } = {}) {
  if (phone) {
    const pct = item.has_progress ? Math.max(0, Math.min(100, Math.round(item.book_percent || 0))) : 0;
    return `
      <div class="now-row" data-preview-doc="${e(item.doc_id)}" data-belt-open="${e(item.doc_id)}" role="button" tabindex="0" aria-label="打开 ${e(item.title)}">
        <div class="now-belt-cover">
          ${renderMiniCover(item)}
          ${pct >= 1 ? `<span class="now-belt-progress" aria-hidden="true"><i style="width:${pct}%"></i></span>` : ""}
        </div>
        <span class="now-belt-title">${e(item.title)}</span>
      </div>`;
  }
  const progressLabel = rowProgressLabel(item);
  return `
    <div class="now-row" data-preview-doc="${e(item.doc_id)}" role="button" tabindex="0">
      ${renderMiniCover(item)}
      <div class="now-row-info">
        <h3 class="now-row-title">${e(item.title)}</h3>
        ${item.snippet ? `<p class="now-row-snippet">${e(item.snippet)}</p>` : ""}
      </div>
      <div class="now-row-meta">
        ${progressLabel ? `<span>${e(progressLabel)}</span>` : ""}
        <button type="button" class="now-row-go" data-open-doc="${e(item.doc_id)}">继续 →</button>
      </div>
    </div>`;
}

export async function renderStudyNow(ctx, scope) {
  const progressEnabled = ctx.enabled("progress");
  const collectionsEnabled = ctx.enabled("collections");

  let items = [];
  let allDocs = [];
  let isFallbackUnread = false;

  if (!progressEnabled) {
    // Plugin-off degradation: never call /api/progress/*
    const [docsRaw, logs] = await Promise.all([
      api("/documents", { signal: scope.signal }),
      api("/reading-log", { signal: scope.signal }),
    ]);
    if (scope.signal.aborted) return;
    allDocs = (docsRaw || []).filter((d) => d.reading_space !== "children");
    const unarchived = allDocs.filter((d) => !d.archived);
    if (!unarchived.length) {
      renderEmptyFrontispiece(ctx, scope, allDocs);
      return;
    }
    const logTime = new Map();
    for (const l of logs || []) {
      const ts = l.finished_at || l.created_at || "";
      if (!logTime.has(l.doc_id) || ts > logTime.get(l.doc_id)) {
        logTime.set(l.doc_id, ts);
      }
    }
    unarchived.sort((a, b) =>
      String(logTime.get(b.id) || b.created_at || "").localeCompare(
        String(logTime.get(a.id) || a.created_at || ""),
      ),
    );
    items = unarchived.slice(0, 5).map((d) => ({
      item_type: "article",
      book_id: null,
      doc_id: d.id,
      title: d.title,
      author: d.author || "",
      source: d.source || "text",
      chapter_index: null,
      chapter_count: null,
      chapter_title: "",
      scroll_ratio: 0,
      book_percent: 0,
      has_progress: false,
      snippet: "",
      updated_at: logTime.get(d.id) || d.created_at || null,
    }));
    isFallbackUnread = true;
  } else {
    const phoneNow = isPhoneWidth();
    const [readingNowResult, catalogOutcome] = await Promise.all([
      fetchReadingNow(ctx, { limit: phoneNow ? 8 : 5, signal: scope.signal }),
      phoneNow
        ? fetchCatalog(ctx, { signal: scope.signal }).then(
            (data) => ({ data, error: null }),
            (error) => ({ data: null, error }),
          )
        : Promise.resolve({ data: null, error: null }),
    ]);
    if (scope.signal.aborted) return;
    items = (readingNowResult.items || []).map((x) => ({
      ...x,
      has_progress: true,
    }));

    // On handset, merge newly imported unread books right behind active reading
    // items so a freshly imported book (e.g. from #/search) appears immediately
    // in the home candidate belt instead of vanishing until manually opened.
    const toNowEntry = (x) => {
      const docId =
        x.item_type === "book"
          ? x.is_pdf
            ? pdfReadingDocument(x).docId
            : x.chapters?.[0]?.doc_id
          : x.doc_id ?? x.id;
      const hasProg = x.reading_state === "reading" || x.reading_state === "finished";
      return {
        item_type: x.item_type,
        book_id: x.book_id ?? null,
        doc_id: docId,
        title: x.title,
        author: x.author || "",
        source: x.source || "text",
        chapter_index: x.item_type === "book" ? (x.chapters?.[0]?.idx ?? 0) : null,
        chapter_count: x.chapter_count ?? x.chapters?.length ?? null,
        chapter_title: x.chapters?.[0]?.title || "",
        scroll_ratio: 0,
        book_percent: x.progress_percent ?? 0,
        has_progress: hasProg,
        snippet: "",
        updated_at: x.last_read_at || x.created_at || null,
      };
    };

    if (!items.length) {
      if (catalogOutcome.error && catalogOutcome.error?.name !== "AbortError") {
        throw catalogOutcome.error;
      }
      const catalog = catalogOutcome.data || (await fetchCatalog(ctx, { signal: scope.signal }));
      if (scope.signal.aborted) return;
      if (!catalog.items.length) {
        renderEmptyFrontispiece(ctx, scope, []);
        scheduleAndroidHomeSnapshot(scope, "");
        return;
      }
      isFallbackUnread = true;
      const unreadFirst = [
        ...catalog.items.filter((x) => x.reading_state === "unread"),
        ...catalog.items.filter((x) => x.reading_state !== "unread"),
      ];
      items = unreadFirst.slice(0, phoneNow ? 8 : 4).map(toNowEntry).filter((x) => x.doc_id != null);
      if (!items.length) {
        renderEmptyFrontispiece(ctx, scope, []);
        scheduleAndroidHomeSnapshot(scope, "");
        return;
      }
    } else if (phoneNow && items.length < 8 && catalogOutcome.data) {
      const catalog = catalogOutcome.data;
      const seenBooks = new Set(items.filter((x) => x.book_id != null).map((x) => String(x.book_id)));
      const seenDocs = new Set(items.filter((x) => x.doc_id != null).map((x) => String(x.doc_id)));
      const unreadAdded = (catalog.items || [])
        .filter((x) => x.reading_state === "unread")
        .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")))
        .map(toNowEntry)
        .filter((x) => {
          if (x.doc_id == null) return false;
          if (x.book_id != null && seenBooks.has(String(x.book_id))) return false;
          if (seenDocs.has(String(x.doc_id))) return false;
          if (x.book_id != null) seenBooks.add(String(x.book_id));
          seenDocs.add(String(x.doc_id));
          return true;
        });
      items = [...items, ...unreadAdded].slice(0, 8);
    }
  }

  let selectedItem = null;
  let previewController = null;
  const excerptCache = new Map();
  scope.cleanup(() => {
    previewController?.abort();
    cancelPendingAndroidSnapshot();
  });

  const loadExcerpt = async (item, signal) => {
    const cacheKey = `${item.doc_id}:${item.has_progress ? "p" : "o"}`;
    if (excerptCache.has(cacheKey)) return excerptCache.get(cacheKey);
    const data =
      !progressEnabled || !item.has_progress
        ? await fetchOpeningExcerpt(item.doc_id, { signal })
        : await fetchProgressExcerpt(item.doc_id, { signal });
    excerptCache.set(cacheKey, data);
    return data;
  };

  const phone = isPhoneWidth();
  const initialItem = items[0];
  const initialLeftHtml = phone
    ? renderPhoneLeafHtml(initialItem, { blocks: [] })
    : '<div class="study-page-kicker">此刻</div><p class="study-muted">正在展开书页…</p>';

  const lastChildrenAt = Number(local.get("children-last-used-at", 0)) || 0;
  const recentChildrenCard =
    lastChildrenAt > 0 && Date.now() - lastChildrenAt <= 14 * 24 * 3600 * 1000
      ? `<a class="now-children-card" href="#/children" data-children-recent-card>
          <span class="now-children-badge">绘本空间</span>
          <strong>继续亲子绘本阅读 →</strong>
        </a>`
      : "";
  const discoverHintHtml =
    items.length === 1
      ? '<p class="now-single-hint"><a href="#/search?from=discover">找下一本书 →</a></p>'
      : "";

  const rightHtml = phone
    ? `
      <div class="now-list${items.length === 1 ? " is-single" : ""}" id="now-reading-list" aria-label="书带：横滑切换预览，轻点进入阅读">
        ${items.map((it) => renderReadingRow(it, { phone: true })).join("")}
      </div>
      <div class="now-resurface-slot" id="now-resurface-slot"></div>
      ${recentChildrenCard}
      ${discoverHintHtml}`
    : `
      <div class="study-page-kicker">在读</div>
      <div class="now-list" id="now-reading-list">
        ${items.map((it) => renderReadingRow(it, { phone: false })).join("")}
      </div>
      ${recentChildrenCard}
      ${items.length === 1 ? '<p class="now-single-hint">从顶栏 ＋ 放入下一本书，或<a href="#/search?from=discover">去发现公版好书 →</a></p>' : items.length === 2 ? '<p class="now-single-hint"><a href="#/search?from=discover">去发现更多公版精排好书 →</a></p>' : ""}`;

  const shell = mountStudyBook(ctx, {
    activeTab: "now",
    stageClass: phone ? "is-handset-home" : "",
    leftHtml: initialLeftHtml,
    rightHtml,
    ariaLabel: "此刻",
  });

  const highlightBeltDoc = (docId, { animate = false, signal = null } = {}) => {
    $$("[data-preview-doc]", shell.right).forEach((el) => {
      const active = el.dataset.previewDoc === String(docId);
      el.classList.toggle("is-selected", active);
      el.setAttribute("aria-pressed", String(active));
      if (active && animate) {
        const anim = $(".mini-cover", el)?.animate(
          [
            { transform: "translateY(0) scale(0.97)" },
            { transform: "translateY(-4px) scale(1.03)" },
            { transform: "translateY(-2px) scale(1.01)" },
          ],
          { duration: 280, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
        if (anim && signal) {
          signal.addEventListener("abort", () => anim.cancel(), { once: true });
        }
      }
    });
  };
  highlightBeltDoc(initialItem.doc_id);

  const selectPreview = async (docId) => {
    const next = items.find((x) => String(x.doc_id) === String(docId));
    if (!next || next === selectedItem) return;
    const prevItem = selectedItem;
    const prevIdx = items.indexOf(prevItem);
    const nextIdx = items.indexOf(next);
    const dir = prevIdx >= 0 && nextIdx >= 0 && nextIdx !== prevIdx ? (nextIdx > prevIdx ? 1 : -1) : 1;
    const switching = Boolean(prevItem) && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const phoneNow = isPhoneWidth();

    cancelPendingAndroidSnapshot();
    previewController?.abort();
    previewController = new AbortController();
    const signal = previewController.signal;

    highlightBeltDoc(docId, { animate: switching, signal });

    // On phone, immediately paint same-height title/author/snippet Hero with the NEW
    // data-open-doc so tapping Hero mid-load can never open the previous book or stall at 0.45 opacity.
    const cacheKey = `${next.doc_id}:${next.has_progress ? "p" : "o"}`;
    const cached = excerptCache.get(cacheKey);
    if (phoneNow && !cached) {
      shell.left.innerHTML = renderPhoneLeafHtml(next, { blocks: [] });
    }

    let loadingTimer = setTimeout(() => {
      if (signal.aborted || scope.signal.aborted) return;
      shell.left.setAttribute("aria-busy", "true");
    }, 250);
    const clearLoadingTimer = () => {
      if (loadingTimer) {
        clearTimeout(loadingTimer);
        loadingTimer = null;
      }
      shell.left.removeAttribute("aria-busy");
    };
    signal.addEventListener("abort", clearLoadingTimer, { once: true });

    try {
      const excerpt = cached || (await loadExcerpt(next, signal));
      clearLoadingTimer();
      if (signal.aborted || scope.signal.aborted) return;
      selectedItem = next;
      shell.left.innerHTML = phoneNow ? renderPhoneLeafHtml(next, excerpt) : renderExcerptHtml(next, excerpt);
      if (switching) {
        const card = phoneNow ? $(".now-leaf", shell.left) : $(".now-excerpt-surface", shell.left);
        const glide = card?.animate(
          [
            { opacity: 0.25, transform: `translateX(${dir * 18}px)` },
            { opacity: 1, transform: "translateX(0)" },
          ],
          { duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
        if (glide) signal.addEventListener("abort", () => glide.cancel(), { once: true });
      }
      scheduleAndroidHomeSnapshot(scope, next.doc_id);
    } catch (err) {
      clearLoadingTimer();
      if (err?.name === "AbortError" || signal.aborted || scope.signal.aborted) return;
      // Do NOT lock selectedItem to a failed book so retrying works cleanly.
      selectedItem = prevItem;
      shell.left.innerHTML = `<div class="study-page-kicker">此刻</div>${errorBox(err)}`;
    }
  };
  void selectPreview(initialItem.doc_id);

  // Phone hybrid book-belt: horizontal scroll-snap updates the upper Hero preview live,
  // while tapping ANY cover directly opens that book (suppressed cleanly if dragged/scrolled).
  let suppressBeltClick = false;
  if (phone) {
    const belt = $("#now-reading-list", shell.right);
    if (belt && items.length > 1) {
      let scrollRaf = 0;
      let commitTimer = 0;
      let visualDocId = String(initialItem.doc_id);

      const nearestBeltDocId = () => {
        const beltRect = belt.getBoundingClientRect();
        const centerX = beltRect.left + beltRect.width / 2;
        let bestId = visualDocId;
        let bestDist = Infinity;
        for (const el of $$("[data-preview-doc]", belt)) {
          const r = el.getBoundingClientRect();
          const d = Math.abs(r.left + r.width / 2 - centerX);
          if (d < bestDist) {
            bestDist = d;
            bestId = el.dataset.previewDoc;
          }
        }
        return bestId;
      };

      const commitCentered = () => {
        clearTimeout(commitTimer);
        commitTimer = 0;
        if (scope.signal.aborted) return;
        const id = nearestBeltDocId();
        visualDocId = id;
        highlightBeltDoc(id);
        void selectPreview(id);
      };

      scope.on(belt, "scroll", () => {
        if (!scrollRaf) {
          scrollRaf = requestAnimationFrame(() => {
            scrollRaf = 0;
            if (scope.signal.aborted) return;
            const id = nearestBeltDocId();
            if (id && id !== visualDocId) {
              visualDocId = id;
              highlightBeltDoc(id);
            }
          });
        }
        clearTimeout(commitTimer);
        commitTimer = setTimeout(commitCentered, 110);
      }, { passive: true });
      scope.on(belt, "scrollend", commitCentered);
      scope.cleanup(() => {
        cancelAnimationFrame(scrollRaf);
        clearTimeout(commitTimer);
      });

      // Track pointer/touch movement and scrollLeft delta so horizontal swipes never trigger tap-to-open.
      let dragStart = null;
      scope.on(belt, "pointerdown", (ev) => {
        suppressBeltClick = false;
        dragStart = { x: ev.clientX, y: ev.clientY, scrollLeft: belt.scrollLeft };
      });
      scope.on(belt, "pointermove", (ev) => {
        if (!dragStart) return;
        if (
          Math.hypot(ev.clientX - dragStart.x, ev.clientY - dragStart.y) > 10 ||
          Math.abs(belt.scrollLeft - dragStart.scrollLeft) > 6
        ) {
          suppressBeltClick = true;
        }
      });
      scope.on(belt, "pointercancel", () => {
        dragStart = null;
        suppressBeltClick = false;
      });
      scope.on(belt, "pointerup", () => {
        if (dragStart && Math.abs(belt.scrollLeft - dragStart.scrollLeft) > 6) {
          suppressBeltClick = true;
        }
        dragStart = null;
      });
    }
  }

  scope.on(shell.book, "click", (ev) => {
    const snooze = ev.target.closest("[data-resurface-snooze]");
    if (snooze) {
      const recordId = Number(snooze.dataset.resurfaceSnooze);
      void busy(snooze, async () => {
        const value = await api("/collections/resurface", {
          method: "POST",
          body: { action: "snooze", id: recordId },
          signal: scope.signal,
        });
        if (scope.signal.aborted) return;
        const card = snooze.closest(".now-resurface");
        if (card) card.outerHTML = renderResurfaceHtml(value, null, { showEmpty: true });
        if (!value?.item && value?.reason) toast(value.reason);
      }).catch(err => {
        if (!scope.signal.aborted) toast(err.message, { error: true });
      });
      return;
    }
    const next = ev.target.closest("[data-resurface-next]");
    if (next) {
      void busy(next, async () => {
        const value = await api("/collections/resurface", {
          method: "POST", body: { action: "next" }, signal: scope.signal,
        });
        if (scope.signal.aborted) return;
        if (value.item) next.closest(".now-resurface").outerHTML = renderResurfaceHtml(value);
        else toast(value.reason);
      }).catch(err => {
        if (!scope.signal.aborted) toast(err.message, { error: true });
      });
      return;
    }
    if (ev.target.closest(".now-resurface-menu")) return;
    const jumpResurface = ev.target.closest("[data-resurface-jump]");
    if (jumpResurface) {
      const recordId = jumpResurface.dataset.resurfaceJump;
      void jumpToCollection(ctx, recordId, scope.signal).catch(err => {
        if (!scope.signal.aborted) {
          toast(err?.message || "原文暂不可定位，仍保留当前收藏快照。");
        }
      });
      return;
    }
    // Phone book-belt tap: directly open the tapped book (suppressed if gesture was horizontal scroll).
    const beltOpen = ev.target.closest("[data-belt-open]");
    if (beltOpen && isPhoneWidth()) {
      if (suppressBeltClick) {
        suppressBeltClick = false;
        return;
      }
      ev.stopPropagation();
      navigateToReading(ctx, Number(beltOpen.dataset.beltOpen), null, scope);
      return;
    }
    const openBtn = ev.target.closest("[data-open-doc]");
    if (openBtn) {
      if (ev.target.closest(".now-excerpt-body") && !window.getSelection().isCollapsed) return;
      ev.stopPropagation();
      navigateToReading(ctx, Number(openBtn.dataset.openDoc), null, scope);
      return;
    }
    const row = ev.target.closest("[data-preview-doc]");
    if (row) {
      void selectPreview(row.dataset.previewDoc);
    }
  });

  scope.on(shell.book, "keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    const jumpResurface = ev.target.closest("[data-resurface-jump]");
    if (jumpResurface && !ev.target.closest("button,a,summary")) {
      ev.preventDefault();
      void jumpToCollection(ctx, jumpResurface.dataset.resurfaceJump, scope.signal).catch(err => {
        if (!scope.signal.aborted) {
          toast(err?.message || "原文暂不可定位，仍保留当前收藏快照。");
        }
      });
      return;
    }
    const beltOpen = ev.target.closest("[data-belt-open]");
    if (beltOpen && isPhoneWidth() && !ev.target.closest("button,a")) {
      ev.preventDefault();
      navigateToReading(ctx, Number(beltOpen.dataset.beltOpen), null, scope);
      return;
    }
    const openEl = ev.target.closest("[data-open-doc]");
    if (openEl && !ev.target.closest("button,a")) {
      ev.preventDefault();
      navigateToReading(ctx, Number(openEl.dataset.openDoc), null, scope);
      return;
    }
    const row = ev.target.closest("[data-preview-doc]");
    if (row && !ev.target.closest("button,a")) {
      ev.preventDefault();
      void selectPreview(row.dataset.previewDoc);
    }
  });

  const showResurface = async () => {
    if (!collectionsEnabled) return;
    const { value, error } = await loadResurface(scope.signal);
    if (scope.signal.aborted) return;
    const html = renderResurfaceHtml(value, error);
    const slot = $("#now-resurface-slot", shell.right);
    if (slot) slot.innerHTML = html;
    else shell.right.insertAdjacentHTML("beforeend", html);
  };
  await showResurface();

  // Warm the top 3 Home books sequentially in the background after first paint so
  // tapping ANY book opens with 0ms backend analysis delay and 0ms network wait.
  if (typeof ctx.prefetchReadingDoc === "function" && items.length) {
    const topIds = items
      .slice(0, 3)
      .map((item) => Number(item.doc_id))
      .filter((id) => Number.isSafeInteger(id) && id > 0);
    let idx = 0;
    let prefetchTimer = 0;
    const stepPrefetch = async () => {
      if (scope.signal.aborted || idx >= topIds.length) return;
      const docId = topIds[idx++];
      try {
        await ctx.prefetchReadingDoc(docId);
      } catch {
        // Best-effort idle warmup only.
      }
      if (!scope.signal.aborted && idx < topIds.length) {
        prefetchTimer = setTimeout(() => void stepPrefetch(), 220);
      }
    };
    prefetchTimer = setTimeout(() => void stepPrefetch(), 350);
    scope.cleanup(() => clearTimeout(prefetchTimer));
  }
}
