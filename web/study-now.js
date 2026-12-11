import { $, $$, e, api, busy, toast, errorBox } from "./core.js";
import {
  fetchReadingNow,
  fetchProgressExcerpt,
  fetchOpeningExcerpt,
  fetchCatalog,
  pdfReadingDocument,
  apiOrNotFound,
} from "./study-api.js";
import { mountStudyBook, navigateToReading } from "./study-book-shell.js";
import { renderMiniCover } from "./mini-cover.js";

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
  const subtitle = item.chapter_title
    ? `${item.title} · ${item.chapter_title}`
    : item.chapter_index != null
      ? `${item.title} · Chapter ${item.chapter_index + 1}`
      : item.title;

  const paragraphs = blocks.length
    ? blocks
        .slice(0, 4)
        .map((b, idx) => {
          if (resume && b.id === resume.block_id) {
            return `<p>${renderPencilBlock(b.text, resume.start)}</p>`;
          }
          if (!resume && idx === Math.min(blocks.length - 1, 2) && (item.scroll_ratio || 0) > 0) {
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

function renderResurfaceHtml(resurface, error = null) {
  if (error) {
    return `
    <section class="now-resurface" aria-label="再次遇见">
      <div class="now-resurface-head">
        <span>再次遇见</span>
      </div>
      ${errorBox(error)}
    </section>`;
  }
  if (!resurface?.enabled || !resurface?.item) return "";
  const item = resurface.item;
  const source = [item.book_title, item.title]
    .filter((v, i, arr) => v && arr.indexOf(v) === i)
    .join(" · ");
  return `
    <section class="now-resurface" aria-label="再次遇见">
      <div class="now-resurface-head">
        <span>再次遇见</span>
        <a href="#/notes" class="study-muted">查看批注</a>
      </div>
      <blockquote>“${e(item.quote)}”</blockquote>
      ${source ? `<div class="now-resurface-source">— ${e(source)}</div>` : ""}
    </section>`;
}

function renderEmptyFrontispiece(ctx, scope, docs) {
  mountStudyBook(ctx, {
    activeTab: "now",
    emptyMode: true,
    bookClass: "study-book-empty",
    leftHtml: `
      <section class="welcome study-empty-left">
        <div class="eyebrow">READ WITH UNDERSTANDING</div>
        <h2>好的阅读体验，<br>是忘记自己在读英文。</h2>
        <p class="study-empty-sample">Curiosity is a quiet form of <span>courage<span class="sample-gloss">勇气</span></span>.</p>
        <p class="study-muted">英文在前，理解就在旁边。</p>
      </section>`,
    rightHtml: `
      <div class="study-empty-right">
        <button type="button" class="primary" id="welcome-import">＋ 放进第一本书</button>
        <div class="study-empty-links">
          <button type="button" class="text-button" id="try-sample">体验示例文章 →</button>
          <button type="button" class="text-button" id="try-grammar-sample">体验长难句</button>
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
  return item.item_type === "book" ? "书籍" : "文章";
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

function renderReadingRow(item, selectedDocId) {
  const active = item.doc_id === selectedDocId;
  return `
    <div class="now-row${active ? " is-selected" : ""}" data-preview-doc="${e(item.doc_id)}" role="button" tabindex="0">
      ${renderMiniCover(item)}
      <div class="now-row-info">
        <h3 class="now-row-title">${e(item.title)}</h3>
        ${item.snippet ? `<p class="now-row-snippet">${e(item.snippet)}</p>` : ""}
      </div>
      <div class="now-row-meta">
        <span>${e(rowProgressLabel(item))}</span>
        <button type="button" class="now-row-go" data-open-doc="${e(item.doc_id)}">继续 →</button>
      </div>
    </div>`;
}

export async function renderStudyNow(ctx, scope) {
  const progressEnabled = ctx.enabled("progress");
  const collectionsEnabled = ctx.enabled("collections");

  let items = [];
  let resurface = null;
  let resurfaceError = null;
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
      snippet: "",
      updated_at: logTime.get(d.id) || d.created_at || null,
    }));
    isFallbackUnread = true;
    if (collectionsEnabled) {
      const result = await loadResurface(scope.signal);
      resurface = result.value;
      resurfaceError = result.error;
    }
  } else {
    const [readingNowResult, resurfaceResult] = await Promise.all([
      fetchReadingNow(ctx, { limit: 5, signal: scope.signal }),
      collectionsEnabled
        ? loadResurface(scope.signal)
        : Promise.resolve({ value: null, error: null }),
    ]);
    if (scope.signal.aborted) return;
    items = readingNowResult.items;
    resurface = resurfaceResult.value;
    resurfaceError = resurfaceResult.error;

    if (!items.length) {
      const catalog = await fetchCatalog(ctx, { signal: scope.signal });
      if (scope.signal.aborted) return;
      if (!catalog.items.length) {
        renderEmptyFrontispiece(ctx, scope, []);
        return;
      }
      isFallbackUnread = true;
      const unreadFirst = [
        ...catalog.items.filter((x) => x.reading_state === "unread"),
        ...catalog.items.filter((x) => x.reading_state !== "unread"),
      ];
      items = unreadFirst.slice(0, 4).map((x) => {
        const docId =
          x.item_type === "book"
            ? x.is_pdf
              ? pdfReadingDocument(x).docId
              : x.chapters?.[0]?.doc_id
            : x.doc_id ?? x.id;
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
          snippet: "",
          updated_at: x.last_read_at || x.created_at || null,
        };
      }).filter((x) => x.doc_id != null);
      if (!items.length) {
        renderEmptyFrontispiece(ctx, scope, []);
        return;
      }
    }
  }

  // Single state machine + single AbortController for preview switching
  let selectedItem = items[0];
  let previewController = null;
  scope.cleanup(() => previewController?.abort());

  const loadExcerpt = async (item, signal) => {
    if (!progressEnabled || isFallbackUnread) {
      return fetchOpeningExcerpt(item.doc_id, { signal });
    }
    return fetchProgressExcerpt(item.doc_id, { signal });
  };

  const singleMode = items.length === 1 && !isFallbackUnread;
  const excerptRequest = loadExcerpt(selectedItem, scope.signal);
  // Start side requests alongside the excerpt; their failure stays in the right page.
  const sideRequest = singleMode
    ? Promise.all([
        selectedItem.item_type === "book" && selectedItem.book_id && ctx.enabled("library")
          ? optionalApi(`/library/books/${selectedItem.book_id}`, { signal: scope.signal }, null)
          : Promise.resolve(null),
        ctx.enabled("notes")
          ? optionalApi(`/notes?doc_id=${selectedItem.doc_id}`, { signal: scope.signal }, [])
          : Promise.resolve([]),
      ]).then(
        ([bookDetail, notesList]) => ({ bookDetail, notesList, error: null }),
        (error) => ({ bookDetail: null, notesList: [], error }),
      )
    : Promise.resolve({ bookDetail: null, notesList: [], error: null });

  let initialExcerpt = null;
  let initialExcerptError = null;
  try {
    initialExcerpt = await excerptRequest;
    if (scope.signal.aborted) return;
  } catch (err) {
    if (scope.signal.aborted || err?.name === "AbortError") return;
    initialExcerptError = err;
  }

  const side = await sideRequest;
  if (scope.signal.aborted) return;
  const singleBookDetail = side.bookDetail;
  const singleNotes = Array.isArray(side.notesList) ? side.notesList.slice(0, 3) : [];
  const singleSideError = side.error;

  const renderRight = () => {
    const resurfaceHtml = renderResurfaceHtml(resurface, resurfaceError);
    if (items.length === 1 && !isFallbackUnread) {
      let secondaryHtml = "";
      if (singleSideError) {
        secondaryHtml = `
          <div class="study-page-kicker">本书信息</div>
          ${errorBox(singleSideError)}`;
      } else if (singleBookDetail?.chapters?.length) {
        secondaryHtml = `
          <div class="study-page-kicker">章节简目</div>
          <div class="now-single-outline">
            ${singleBookDetail.chapters
              .slice(0, 6)
              .map(
                (ch) =>
                  `<a class="now-single-item" href="#/read/${ch.doc_id}"><span>${e(ch.title)}</span><span class="study-muted">第 ${(ch.idx ?? 0) + 1} 章</span></a>`,
              )
              .join("")}
          </div>`;
      } else if (singleNotes.length) {
        secondaryHtml = `
          <div class="study-page-kicker">本书笔记</div>
          <div class="now-single-outline">
            ${singleNotes
              .map(
                (n) =>
                  `<div class="now-single-item"><span>${e(n.body)}</span></div>`,
              )
              .join("")}
          </div>`;
      } else {
        secondaryHtml = `
          <div class="study-page-kicker">在读</div>
          <div class="now-list">${renderReadingRow(selectedItem, selectedItem.doc_id)}</div>`;
      }
      return `${secondaryHtml}<p class="now-single-hint">从顶栏 ＋ 放入下一本书</p>${resurfaceHtml}`;
    }

    return `
      <div class="study-page-kicker">在读</div>
      <div class="now-list" id="now-reading-list">
        ${items.map((item) => renderReadingRow(item, selectedItem.doc_id)).join("")}
      </div>
      ${resurfaceHtml}`;
  };

  const shell = mountStudyBook(ctx, {
    activeTab: "now",
    leftHtml: initialExcerptError
      ? `<div class="study-page-kicker">此刻</div>${errorBox(initialExcerptError)}`
      : renderExcerptHtml(selectedItem, initialExcerpt),
    rightHtml: renderRight(),
    ariaLabel: "此刻",
  });

  const selectPreview = async (docId) => {
    const next = items.find((x) => String(x.doc_id) === String(docId));
    if (!next || next.doc_id === selectedItem.doc_id) return;
    selectedItem = next;
    $$("[data-preview-doc]", shell.right).forEach((el) =>
      el.classList.toggle("is-selected", el.dataset.previewDoc === String(docId)),
    );
    previewController?.abort();
    previewController = new AbortController();
    const signal = previewController.signal;
    try {
      const excerpt = await loadExcerpt(next, signal);
      if (signal.aborted || scope.signal.aborted) return;
      shell.left.innerHTML = renderExcerptHtml(next, excerpt);
    } catch (err) {
      if (err?.name === "AbortError" || signal.aborted || scope.signal.aborted) return;
      shell.left.innerHTML = `<div class="study-page-kicker">此刻</div>${errorBox(err)}`;
    }
  };

  scope.on(shell.book, "click", (ev) => {
    const openBtn = ev.target.closest("[data-open-doc]");
    if (openBtn) {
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
}
