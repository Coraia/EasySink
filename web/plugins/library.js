import { e, api, local } from "../core.js";
import { mountBookEditionQuality } from "../book-source-search.js";
import { mountGutenbergCatalog } from "../public-domain-catalog.js";
import { pdfImportProgress, watchPDFImport } from "./pdf-import-progress.js";

function isPDF(book) {
  return book.source === "pdf" || !!book.pdf;
}
function readingDocument(id) {
  if (typeof id !== "number" && typeof id !== "string") return null;
  const value = Number(id);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}
function pdfChapters(book) {
  return (Array.isArray(book.chapters) ? book.chapters : []).filter(
    (chapter) =>
      chapter.ready !== false &&
      chapter.reading_ready !== false &&
      readingDocument(chapter.doc_id) !== null,
  );
}
function pdfReadingDocument(book, remembered) {
  if (book.pdf?.lifecycle === "recycled")
    return { docId: null, continued: false };
  const chapters = pdfChapters(book);
  const first =
    book.pdf && Object.hasOwn(book.pdf, "reading_doc_id")
      ? readingDocument(book.pdf.reading_doc_id)
      : (readingDocument(book.reading_doc_id) ??
        readingDocument(chapters[0]?.doc_id));
  const previous = readingDocument(remembered);
  const validPrevious =
    previous !== null &&
    (previous === first ||
      chapters.some((chapter) => readingDocument(chapter.doc_id) === previous));
  return { docId: validPrevious ? previous : first, continued: validPrevious };
}
function pdfBookId(book) {
  return book.pdf?.book_id ?? book.book_id ?? book.id;
}
function pdfSubtitle(book) {
  const pageCount = book.pdf?.page_count;
  const count = pdfChapters(book).length;
  const hasReading = pdfReadingDocument(book).docId !== null;
  return [
    Number.isInteger(pageCount) && pageCount > 0
      ? `${pageCount} 原页`
      : "PDF 原件已登记",
    count
      ? `${count} 个可读原页范围`
      : hasReading
        ? "已有可读原页范围"
        : "阅读版待准备",
    book.author,
  ]
    .filter(Boolean)
    .join(" · ");
}
function pdfChapterTitle(chapter) {
  const start = chapter.pdf?.start_page ?? chapter.start_page;
  const end = chapter.pdf?.end_page ?? chapter.end_page;
  if (
    Number.isInteger(start) &&
    start > 0 &&
    Number.isInteger(end) &&
    end >= start
  )
    return `原页 ${start}${end === start ? "" : `–${end}`}`;
  return /原页/.test(chapter.title || "")
    ? chapter.title
    : `原页范围 · ${chapter.title || "阅读内容"}`;
}

export function install(ctx) {
  const read = ctx.hook("read", async (reader) => {
    const { doc, scope } = reader;
    if (!doc.chapter || doc.pdf) return;
    const book = await api(`/library/books/${doc.chapter.book_id}`, { signal: scope.signal });
    if (scope.signal.aborted) return;
    reader.book = book;
    const chapter = `第 ${doc.chapter.idx + 1} / ${doc.chapters.length} 章`;
    const label = `${book.title} · ${chapter} · ${doc.title}`;
    const root = ctx.root.querySelector(".reader");
    root.dataset.bookId = String(book.id);
    root.dataset.bookTitle = book.title;
    for (const element of root.querySelectorAll(".banner-title, .caption-title")) {
      element.textContent = label;
      element.title = label;
    }
  });
  const home = ctx.hook("home", async (view) => {
    const [bookResponse, recycleResponse] = await Promise.allSettled([
      api("/library/books", { signal: view.scope.signal }),
      api("/pdf/recycle", { signal: view.scope.signal }),
    ]);
    if (view.scope.signal.aborted) return;
    if (bookResponse.status === "rejected") throw bookResponse.reason;
    const books = bookResponse.value;
    const recycledBooks =
      recycleResponse.status === "fulfilled" &&
      Array.isArray(recycleResponse.value?.books) &&
      recycleResponse.value.books.every(
        (book) =>
          book &&
          pdfBookId(book) != null &&
          Array.isArray(book.chapters) &&
          book.chapters.every(
            (chapter) => chapter && readingDocument(chapter.doc_id) !== null,
          ),
      )
        ? recycleResponse.value.books
        : null;
    view.pdfRecycleUnavailable = recycledBooks === null;
    const knownRecycled = books.filter(
      (book) => isPDF(book) && book.pdf?.lifecycle === "recycled",
    );
    if (recycledBooks) knownRecycled.push(...recycledBooks);
    const recycledBookIds = new Set(
      knownRecycled.map((book) => String(pdfBookId(book))),
    );
    const recycledDocumentIds = new Set();
    for (const book of knownRecycled) {
      for (const chapter of book.chapters || []) {
        const docId = readingDocument(chapter.doc_id);
        if (docId !== null) recycledDocumentIds.add(docId);
      }
      const readingId = readingDocument(book.pdf?.reading_doc_id);
      if (readingId !== null) recycledDocumentIds.add(readingId);
    }
    // Home's archived filter uses the original documents array, so preserve its
    // identity while hiding retained ranges belonging to known recycled PDFs.
    for (let index = view.documents.length - 1; index >= 0; index--) {
      if (recycledDocumentIds.has(readingDocument(view.documents[index].id)))
        view.documents.splice(index, 1);
    }
    const activeBooks = books.filter(
      (book) => !book.source.startsWith("picturebook:") &&
        (!isPDF(book) || !recycledBookIds.has(String(pdfBookId(book)))),
    );
    view.collections = activeBooks.map((b) => {
      const remembered =
        ctx.enabled("progress") && local.get(`book-chapter:${b.id}`);
      if (isPDF(b)) {
        const { docId, continued } = pdfReadingDocument(b, remembered);
        const card = {
          ...b,
          cardKey: `pdf-${pdfBookId(b)}`,
          statusHref: `#/pdf-status/${encodeURIComponent(pdfBookId(b))}`,
          coverLabel: "EASYSINK / PDF",
          subtitle: pdfSubtitle(b),
          href: docId
            ? `#/read/${docId}`
            : `#/pdf/${encodeURIComponent(pdfBookId(b))}`,
          action: continued ? "继续阅读" : docId ? "打开阅读" : "查看准备状态",
        };
        watchPDFImport(b, view.scope, (next, state) => {
          const reading = pdfReadingDocument(next, remembered);
          Object.assign(card, {
            pdf: next.pdf,
            chapters: next.chapters,
            subtitle: pdfSubtitle(next),
            href: reading.docId ? `#/read/${reading.docId}` : `#/pdf/${encodeURIComponent(pdfBookId(next))}`,
            action: reading.continued ? "继续阅读" : reading.docId ? "开始阅读" : "查看准备状态",
            statusHTML: pdfImportProgress(next, state),
          });
          // Patch only this card. Preserve search, scroll, keyboard focus and
          // the collection model used when filters render the grid again.
          const node = ctx.root.querySelector(`[data-card-key="${card.cardKey}"]`);
          if (!node) return;
          node.querySelector("[data-card-open]").href = card.href;
          node.querySelector("[data-card-subtitle]").textContent = card.subtitle;
          node.querySelector("[data-card-action]").textContent = card.action;
          const status = node.querySelector("[data-card-status]");
          if (status.innerHTML !== card.statusHTML) status.innerHTML = card.statusHTML;
        });
        return card;
      }
      const chapter =
        b.chapters.find((ch) => ch.doc_id === remembered) || b.chapters[0];
      const continued = chapter?.doc_id === remembered;
      return {
        ...b,
        coverLabel: "EASYSINK / " + b.source.toUpperCase(),
        subtitle: `${b.chapter_count} 章 · ${b.author || "已导入"}`,
        readingChapter: chapter ? `${continued ? "续读" : "从"}第 ${chapter.idx + 1} 章 · ${chapter.title}` : "",
        href: chapter ? `#/read/${chapter.doc_id}` : `#/book/${b.id}`,
        action: continued ? "继续阅读" : "打开阅读",
      };
    });
    view.chapterIds = new Set(
      books.flatMap((b) => {
        const digestIds = (b.external?.digest_chapters || [])
          .map((ch) => readingDocument(ch.doc_id))
          .filter((id) => id !== null);
        if (!isPDF(b)) return [...b.chapters.map((ch) => ch.doc_id), ...digestIds];
        // Even an unavailable PDF range belongs to this book, not a second card.
        const ids = (Array.isArray(b.chapters) ? b.chapters : [])
          .map((ch) => readingDocument(ch.doc_id))
          .filter((id) => id !== null);
        ids.push(...digestIds);
        const readingId = pdfReadingDocument(b).docId;
        if (readingId !== null) ids.push(readingId);
        return ids;
      }),
    );
    for (const docId of recycledDocumentIds) view.chapterIds.add(docId);
  });
  const route = ctx.route("book", async (scope, id) => {
    const b = await api("/library/books/" + id, { signal: scope.signal });
    if (scope.signal.aborted) return;
    if (b.source.startsWith("picturebook:")) {
      ctx.navigate("#/children");
      return;
    }
    const statusLabel = (status) =>
      status === "matched"
        ? "已回挂原文"
        : status === "ambiguous"
          ? "多处匹配（未猜测）"
          : status === "too_short"
            ? "引文过短（未定位）"
            : "未定位原文";
    const externalHighlightsHtml = (ext) => {
      const highlights = ext?.highlights || [];
      if (!highlights.length) return "";
      return `<details class="external-highlights-details"><summary>查看全部 ${highlights.length} 条外部划线明细</summary><div class="external-highlights-list">${highlights
        .map(
          (hl) => `<div class="external-highlight-row">
            <div class="row between wrap"><span class="meta">${e(hl.chapter_title || "外部摘读")}</span><span class="external-status-badge is-${e(hl.match_status)}">${statusLabel(hl.match_status)}</span></div>
            <blockquote class="external-highlight-quote">${e(hl.quote)}</blockquote>
            ${hl.note ? `<p class="external-highlight-note">${e(hl.note)}</p>` : ""}
          </div>`,
        )
        .join("")}</div></details>`;
    };
    const renderBoundExternalSection = (ext) => {
      if (!ext) return "";
      const counts = ext.counts || { total: 0, matched: 0, unmatched: 0, ambiguous: 0, too_short: 0 };
      const pendingCount = (counts.unmatched || 0) + (counts.ambiguous || 0) + (counts.too_short || 0);
      const breakdown = [
        counts.unmatched ? `未找到 ${counts.unmatched}` : "",
        counts.ambiguous ? `多处匹配 ${counts.ambiguous}` : "",
        counts.too_short ? `引文过短 ${counts.too_short}` : "",
      ].filter(Boolean).join(" · ");
      const unmatchedChapters = (ext.digest_chapters || []).filter((ch) => ch.unmatched_count > 0);
      return `<section class="card external-panel" id="external-bound-panel">
        <div class="row between wrap">
          <div>
            <div class="eyebrow">外部划线回挂</div>
            <p class="meta">共 ${counts.total} 条 · 已回挂原文 ${counts.matched} 条 · 未定位 ${pendingCount} 条${breakdown ? `（${e(breakdown)}）` : ""}</p>
          </div>
          <button type="button" id="external-rematch">重新匹配原文锚点</button>
        </div>
        <p id="external-bind-status" class="meta" role="status" aria-live="polite"></p>
        ${
          unmatchedChapters.length
            ? `<div class="external-digest-links"><p class="meta">未定位划线保留在不可变摘读篇章中，可继续阅读和查词：</p>${unmatchedChapters
                .map(
                  (ch) =>
                    `<a class="list-item row between" href="#/read/${ch.doc_id}"><div>${e(ch.title)}</div><span class="meta">未定位 ${ch.unmatched_count} 条 →</span></a>`,
                )
                .join("")}</div>`
            : ""
        }
        ${externalHighlightsHtml(ext)}
      </section>`;
    };
    const wireRematch = (bookId) => {
      const button = ctx.root.querySelector("#external-rematch");
      if (!button) return;
      scope.on(button, "click", async () => {
        const statusEl = ctx.root.querySelector("#external-bind-status");
        button.disabled = true;
        button.textContent = "匹配中…";
        try {
          const res = await api(`/external/books/${bookId}/rematch`, { method: "POST" });
          if (scope.signal.aborted) return;
          if (statusEl) {
            statusEl.textContent = `匹配完成：已回挂 ${res.counts.matched} / ${res.counts.total} 条（本次新增 ${res.newly_matched} 条）。`;
          }
          ctx.refresh();
        } catch (err) {
          if (!scope.signal.aborted && statusEl) statusEl.textContent = err.message;
          button.disabled = false;
          button.textContent = "重新匹配原文锚点";
        }
      });
    };
    if (b.source === "external") {
      const allBooks = await api("/library/books", { signal: scope.signal });
      if (scope.signal.aborted) return;
      const candidates = (allBooks || []).filter(
        (item) =>
          item.id !== b.id &&
          item.source !== "external" &&
          !String(item.source || "").startsWith("picturebook:") &&
          !item.external &&
          item.pdf?.lifecycle !== "recycled",
      );
      const ext = b.external || { counts: { total: 0, matched: 0 }, digest_chapters: [] };
      const metaBits = [
        b.author,
        ext.isbn ? `ISBN ${ext.isbn}` : "",
        ext.language ? ext.language.toUpperCase() : "",
        ext.progress != null ? `外部进度 ${Math.round(ext.progress * 100)}%` : "",
      ].filter(Boolean);
      const digestHtml = b.chapters
        .map(
          (ch) =>
            `<a class="list-item row between" href="#/read/${ch.doc_id}"><div><span class="meta">${String(ch.idx + 1).padStart(2, "0")}</span>　${e(ch.title)}</div><span class="meta">${ch.word_count.toLocaleString()} 词 →</span></a>`,
        )
        .join("");
      ctx.root.innerHTML = `<div class="page">
        <div class="page-head">
          <div>
            <div class="eyebrow">外部书单 · ${ext.counts?.total || 0} 条摘录</div>
            <h1>${e(b.title)}</h1>
            <p>${e(metaBits.join(" · ") || "尚未关联本地原件")}</p>
          </div>
          <a class="button" href="#/library">← 书架</a>
        </div>
        <section class="card external-panel" id="external-bind-panel">
          <div class="eyebrow">关联本地原件（EPUB / PDF）</div>
          <p class="meta">关联后将按整书唯一匹配把划线回挂到原文锚点；0 处或多处匹配会保留为摘读篇章，不猜测。</p>
          <div class="row wrap external-bind-controls">
            <label class="button primary">导入并关联 EPUB / PDF<input id="external-bind-file" type="file" accept=".epub,.zip,.pdf,application/pdf" hidden></label>
            ${
              candidates.length
                ? `<select id="external-bind-select" aria-label="选择已有本地书籍"><option value="">或选择书架中已有书籍…</option>${candidates
                    .map(
                      (item) =>
                        `<option value="${item.id}">${e(item.title)}${item.author ? ` · ${e(item.author)}` : ""} (${e(item.source.toUpperCase())})</option>`,
                    )
                    .join("")}</select><button type="button" id="external-bind-submit" disabled>关联并匹配</button>`
                : ""
            }
          </div>
          <p id="external-bind-status" class="meta" role="status" aria-live="polite"></p>
          <div id="external-gutenberg-slot" class="gutenberg-slot"></div>
        </section>
        <section class="card">
          <div class="eyebrow">不可变摘读篇章</div>
          ${digestHtml || '<p class="muted">这条外部书目暂未附带划线，可直接关联本地 EPUB / PDF 开始阅读。</p>'}
          ${externalHighlightsHtml(ext)}
        </section>
      </div>`;
      const statusEl = ctx.root.querySelector("#external-bind-status");
      const fileInput = ctx.root.querySelector("#external-bind-file");
      const selectEl = ctx.root.querySelector("#external-bind-select");
      const submitBtn = ctx.root.querySelector("#external-bind-submit");
      if (selectEl && submitBtn) {
        scope.on(selectEl, "change", () => {
          submitBtn.disabled = !selectEl.value;
        });
        scope.on(submitBtn, "click", async () => {
          if (!selectEl.value) return;
          submitBtn.disabled = true;
          submitBtn.textContent = "关联并匹配中…";
          statusEl.textContent = "正在关联书籍并扫描整书匹配原文锚点…";
          try {
            const res = await api(`/external/books/${b.id}/bind`, {
              method: "POST",
              body: { target_book_id: Number(selectEl.value) },
            });
            if (scope.signal.aborted) return;
            ctx.navigate(`#/book/${res.book_id}`);
          } catch (err) {
            if (!scope.signal.aborted) {
              statusEl.textContent = err.message;
              submitBtn.disabled = false;
              submitBtn.textContent = "关联并匹配";
            }
          }
        });
      }
      if (fileInput) {
        scope.on(fileInput, "change", async () => {
          const file = fileInput.files?.[0];
          if (!file) return;
          fileInput.disabled = true;
          statusEl.textContent = `正在导入 ${file.name} 并匹配原文锚点…`;
          const formData = new FormData();
          formData.append("file", file);
          try {
            const res = await api(`/external/books/${b.id}/bind-file`, {
              method: "POST",
              body: formData,
            });
            if (scope.signal.aborted) return;
            ctx.navigate(`#/book/${res.book_id}`);
          } catch (err) {
            if (!scope.signal.aborted) {
              statusEl.textContent = err.message;
              fileInput.disabled = false;
              fileInput.value = "";
            }
          }
        });
      }
      const gutenbergSlot = ctx.root.querySelector("#external-gutenberg-slot");
      if (gutenbergSlot) {
        mountGutenbergCatalog(gutenbergSlot, scope, {
          initialQuery: b.title || "",
          initialAuthor: b.author || "",
          initialLanguage: ext.language || "",
          bindBookId: b.id,
          autoSearchWhenSynced: true,
          onImported: (res) => {
            ctx.navigate(`#/book/${res.book_id}`);
          },
        });
      }
      return;
    }
    if (isPDF(b)) {
      if (b.pdf?.lifecycle === "recycled") {
        ctx.navigate(`#/pdf/${encodeURIComponent(pdfBookId(b))}`);
        return;
      }
      const chapters = pdfChapters(b);
      const readingId = pdfReadingDocument(b).docId;
      const content = chapters
        .map(
          (ch, index) =>
            `<a class="list-item row between" href="#/read/${readingDocument(ch.doc_id)}"><div><span class="meta">范围 ${String(index + 1).padStart(2, "0")}</span>　${e(pdfChapterTitle(ch))}</div><span class="meta">${Number(ch.word_count || 0).toLocaleString()} 词 →</span></a>`,
        )
        .join("");
      ctx.root.innerHTML = `<div class="page"><div class="page-head"><div><div class="eyebrow">PDF · 原页范围</div><h1>${e(b.title)}</h1><p>${e(pdfSubtitle(b))}</p></div><a class="button" href="#/library">← 书架</a></div><section class="card">${content || (readingId ? `<a class="list-item" href="#/read/${readingId}">打开已就绪原页范围 →</a>` : '<p class="muted">原件已保存在书架，阅读版尚未就绪。</p>')}<a class="list-item" href="#/pdf/${e(encodeURIComponent(pdfBookId(b)))}">原版与转换状态 →</a></section>${renderBoundExternalSection(b.external)}</div>`;
      wireRematch(b.id);
      return;
    }
    const sourceLabel = b.source === "epub" ? "EPUB 电子书" : b.source === "pdf" ? "PDF" : "本地导入";
    ctx.root.innerHTML = `<div class="page"><div class="page-head"><div><div class="eyebrow">${e(sourceLabel)} · ${b.chapters.length} 章</div><h1>${e(b.title)}</h1><p>${e(b.author || "我的书籍")}</p></div><a class="button" href="#/library">← 书架</a></div><div id="edition-quality-slot"></div><section class="card">${b.chapters.map((ch) => `<a class="list-item row between" href="#/read/${ch.doc_id}"><div><span class="meta">${String(ch.idx + 1).padStart(2, "0")}</span>　${e(ch.title)}</div><span class="meta">${ch.word_count.toLocaleString()} 词 →</span></a>`).join("") || '<p class="muted">这本书还没有章节。</p>'}</section>${renderBoundExternalSection(b.external)}</div>`;
    void mountBookEditionQuality(ctx.root.querySelector("#edition-quality-slot"), ctx, scope, b);
    wireRematch(b.id);
  });
  return () => {
    read();
    home();
    route();
  };
}
