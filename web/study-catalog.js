import { $, $$, e, local } from "./core.js";
import { fetchCatalog, pdfReadingDocument } from "./study-api.js";
import { mountStudyBook, renderEmptyShelfSpread } from "./study-book-shell.js";
import { pdfImportProgress, watchPDFImport } from "./plugins/pdf-import-progress.js";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");

function itemHref(ctx, item) {
  if (item.item_type === "book") {
    const remembered = ctx.enabled("progress") && local.get(`book-chapter:${item.book_id}`);
    if (item.is_pdf) {
      const { docId } = pdfReadingDocument(item, remembered);
      const pid = item.pdf?.book_id ?? item.book_id ?? item.id;
      return docId ? `#/read/${docId}` : `#/pdf/${encodeURIComponent(pid)}`;
    }
    const chapter = (item.chapters || []).find((c) => c.doc_id === remembered) || item.chapters?.[0];
    return chapter ? `#/read/${chapter.doc_id}` : `#/book/${item.book_id}`;
  }
  return `#/read/${item.doc_id ?? item.id}`;
}

function itemSubLabel(item) {
  if (item.author && item.author.trim()) return item.author.trim();
  if (item.is_pdf || item.source === "pdf") return "PDF";
  if (item.source === "epub") return "EPUB";
  return "文章";
}

function pdfSubtitle(book) {
  const pageCount = book.pdf?.page_count;
  const chapters = (book.chapters || []).filter((c) => c.ready !== false && c.reading_ready !== false);
  return [
    Number.isInteger(pageCount) && pageCount > 0 ? `${pageCount} 原页` : "PDF",
    chapters.length ? `${chapters.length} 个可读范围` : "准备中",
    book.author,
  ]
    .filter(Boolean)
    .join(" · ");
}

function sortItems(list, sortMode) {
  const arr = [...list];
  if (sortMode === "title") {
    arr.sort((a, b) => String(a.title || "").localeCompare(String(b.title || ""), "en"));
  } else if (sortMode === "author") {
    arr.sort((a, b) => {
      const left = a.author?.trim() || "";
      const right = b.author?.trim() || "";
      return Number(!left) - Number(!right) ||
        left.localeCompare(right, "en") ||
        a.title.localeCompare(b.title, "en");
    });
  } else {
    arr.sort((a, b) =>
      String(b.last_read_at || b.created_at || "").localeCompare(
        String(a.last_read_at || a.created_at || ""),
      ),
    );
  }
  return arr;
}

function columnsPerSpread() {
  const w = window.innerWidth;
  if (w >= 1200) return 4;
  if (w >= 960) return 2;
  return 1;
}

const ROWS_PER_COLUMN = 9;

export async function renderStudyCatalog(ctx, scope, { initialQuery = "" } = {}) {
  const { items: rawItems, archived } = await fetchCatalog(ctx, { signal: scope.signal });
  if (scope.signal.aborted) return;
  if (!rawItems.length && !archived.length) {
    renderEmptyShelfSpread(ctx, scope, {
      activeTab: "catalog",
      kicker: "目录",
      detail: "放进来的书与文章会按在读、未读、读完分部排在这里。",
    });
    return;
  }

  // Enrich items with href & PDF live-import metadata
  const items = rawItems.map((item) => {
    const href = itemHref(ctx, item);
    if (item.is_pdf) {
      const pid = item.pdf?.book_id ?? item.book_id ?? item.id;
      const cardKey = `pdf-${pid}`;
      const enriched = {
        ...item,
        href,
        cardKey,
        pdfSub: pdfSubtitle(item),
        pdfAction: "打开阅读",
        statusHTML: "",
      };
      watchPDFImport(item, scope, (next, state) => {
        const remembered = ctx.enabled("progress") && local.get(`book-chapter:${item.book_id}`);
        const reading = pdfReadingDocument(next, remembered);
        enriched.pdf = next.pdf;
        enriched.chapters = next.chapters;
        enriched.pdfSub = pdfSubtitle(next);
        enriched.href = reading.docId
          ? `#/read/${reading.docId}`
          : `#/pdf/${encodeURIComponent(pid)}`;
        enriched.pdfAction = reading.continued
          ? "继续阅读"
          : reading.docId
            ? "开始阅读"
            : "查看准备状态";
        enriched.statusHTML = pdfImportProgress(next, state);
        const node = ctx.root.querySelector(`[data-card-key="${cardKey}"]`);
        if (!node) return;
        const openEl = node.querySelector("[data-card-open]");
        if (openEl) openEl.href = enriched.href;
        const subEl = node.querySelector("[data-card-subtitle]");
        if (subEl) subEl.textContent = enriched.pdfSub;
        const actEl = node.querySelector("[data-card-action]");
        if (actEl) actEl.textContent = enriched.pdfAction;
        const statusEl = node.querySelector("[data-card-status]");
        if (statusEl && statusEl.innerHTML !== enriched.statusHTML) {
          statusEl.innerHTML = enriched.statusHTML;
        }
      });
      return enriched;
    }
    return { ...item, href };
  });

  const topSearch = $("#shelf-search");
  let filter = "all"; // all | reading | unread | finished | archived
  let sortMode = "recent"; // recent | title | author
  let query = initialQuery || topSearch?.value?.trim() || "";
  let letter = "";
  let pageIndex = 0;

  const shell = mountStudyBook(ctx, {
    activeTab: "catalog",
    bookClass: "study-book-catalog",
    ariaLabel: "目录",
  });

  const buildRows = () => {
    const q = query.trim().toLowerCase();
    const matches = (item) => {
      if (q) {
        const hay = `${item.title || ""} ${item.author || ""} ${(item.chapters || []).map((c) => c.title).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (letter) {
        const first = String(item.title || "").trim().charAt(0).toUpperCase();
        if (first !== letter) return false;
      }
      return true;
    };

    if (filter === "archived") {
      const list = sortItems(archived.filter(matches), sortMode);
      const rows = [{ kind: "part", title: "归档", key: "archived" }];
      list.forEach((item, idx) => {
        rows.push({
          kind: "entry",
          num: idx + 1,
          item: { ...item, item_type: "article", doc_id: item.id, href: `#/read/${item.id}`, reading_state: "archived" },
        });
      });
      return rows;
    }

    const parts = [
      { key: "reading", title: "第一部 · 在读" },
      { key: "unread", title: "第二部 · 未读" },
      { key: "finished", title: "第三部 · 读完" },
    ];
    const rows = [];
    for (const part of parts) {
      if (filter !== "all" && filter !== part.key) continue;
      const partItems = sortItems(
        items.filter((x) => x.reading_state === part.key && matches(x)),
        sortMode,
      );
      if (!partItems.length) continue;
      rows.push({ kind: "part", title: part.title, key: part.key });
      // Each part is independently numbered starting from 1.
      partItems.forEach((item, idx) => {
        rows.push({ kind: "entry", num: idx + 1, item });
      });
    }
    return rows;
  };

  const renderEntry = (row) => {
    if (row.kind === "part") {
      return `<div class="catalog-part-head" data-catalog-part="${e(row.key)}">${e(row.title)}</div>`;
    }
    const { num, item } = row;
    let stateHtml = "";
    if (item.reading_state === "reading") {
      stateHtml = `<span class="catalog-entry-state">${Math.max(1, item.progress_percent || 0)}%</span>`;
    } else if (item.reading_state === "finished") {
      stateHtml = '<span class="catalog-entry-state is-done" aria-label="已读完">✓</span>';
    }
    if (item.cardKey) {
      return `
        <article class="catalog-entry" data-card-key="${e(item.cardKey)}" data-catalog-state="${e(item.reading_state)}">
          <a data-card-open href="${e(item.href)}">
            <div class="catalog-entry-top">
              <span class="catalog-entry-num">${num}.</span>
              <span class="catalog-entry-line">
                <span class="catalog-entry-title">${e(item.title)}</span>
                <span class="catalog-entry-dots" aria-hidden="true"></span>
                ${stateHtml}
              </span>
            </div>
            <div class="catalog-entry-sub" data-card-subtitle>${e(item.pdfSub || itemSubLabel(item))}</div>
            <div class="catalog-entry-pdf-meta"><span data-card-action>${e(item.pdfAction || "打开阅读")}</span><span data-card-status>${item.statusHTML || ""}</span></div>
          </a>
        </article>`;
    }
    return `
      <a class="catalog-entry" href="${e(item.href)}" data-catalog-state="${e(item.reading_state)}">
        <div class="catalog-entry-top">
          <span class="catalog-entry-num">${num}.</span>
          <span class="catalog-entry-line">
            <span class="catalog-entry-title">${e(item.title)}</span>
            <span class="catalog-entry-dots" aria-hidden="true"></span>
            ${stateHtml}
          </span>
        </div>
        <div class="catalog-entry-sub">${e(itemSubLabel(item))}</div>
      </a>`;
  };

  const draw = () => {
    const counts = {
      all: items.length,
      reading: items.filter((x) => x.reading_state === "reading").length,
      unread: items.filter((x) => x.reading_state === "unread").length,
      finished: items.filter((x) => x.reading_state === "finished").length,
    };

    const cols = columnsPerSpread();
    const rows = buildRows();
    const missingAuthors = sortMode === "author" &&
      rows.some(row => row.kind === "entry" && !row.item.author?.trim());
    const capacity = cols * ROWS_PER_COLUMN;
    const totalPages = Math.max(1, Math.ceil(rows.length / capacity));
    pageIndex = Math.min(pageIndex, totalPages - 1);
    const pageRows = rows.slice(pageIndex * capacity, (pageIndex + 1) * capacity);

    const buckets = Array.from({ length: cols }, () => []);
    pageRows.forEach((row, idx) => {
      const colIdx = Math.min(cols - 1, Math.floor(idx / ROWS_PER_COLUMN));
      buckets[colIdx].push(row);
    });
    // A part heading never ends a column: it moves over to head its entries.
    for (let i = 0; i < cols - 1; i++) {
      if (buckets[i].at(-1)?.kind === "part") buckets[i + 1].unshift(buckets[i].pop());
    }

    const leftCols = cols === 4 ? buckets.slice(0, 2) : cols === 2 ? buckets.slice(0, 1) : buckets;
    const rightCols = cols === 4 ? buckets.slice(2, 4) : cols === 2 ? buckets.slice(1, 2) : [];

    const renderColumns = (colList) =>
      colList
        .map(
          (col) =>
            `<div class="catalog-col">${col.map(renderEntry).join("")}</div>`,
        )
        .join("");

    const emptyMsg =
      rows.length === 0
        ? `<p class="study-muted">${query || letter ? "没有找到匹配的书目。" : "这里还没有书目。"}</p>`
        : "";

    shell.left.innerHTML = `
      <div class="catalog-head">
        <div class="catalog-head-left">
          <h1 class="catalog-title">目录</h1>
          <div class="catalog-filters" role="group" aria-label="按阅读状态筛选">
            <button type="button" class="catalog-filter-btn${filter === "all" ? " is-active" : ""}" data-cat-filter="all">全部 ${counts.all}</button>
            <span>·</span>
            <button type="button" class="catalog-filter-btn${filter === "reading" ? " is-active" : ""}" data-cat-filter="reading">在读 ${counts.reading}</button>
            <span>·</span>
            <button type="button" class="catalog-filter-btn${filter === "unread" ? " is-active" : ""}" data-cat-filter="unread">未读 ${counts.unread}</button>
            <span>·</span>
            <button type="button" class="catalog-filter-btn${filter === "finished" ? " is-active" : ""}" data-cat-filter="finished">读完 ${counts.finished}</button>
          </div>
        </div>
      </div>
      <div class="catalog-body-left">
        <nav class="catalog-az" aria-label="字母索引">
          ${ALPHABET.map((ch) => `<button type="button" class="${letter === ch ? "is-active" : ""}" data-az="${ch}">${ch}</button>`).join("")}
        </nav>
        <div class="catalog-cols" data-catalog-cols="${cols}">
          ${emptyMsg || renderColumns(leftCols)}
        </div>
      </div>
      <div class="catalog-footer">
        ${
          archived.length > 0
            ? filter === "archived"
              ? '<button type="button" class="text-button" data-cat-filter="all">← 返回目录</button>'
              : `<button type="button" class="text-button" data-cat-filter="archived">归档 ${archived.length} 本 →</button>`
            : "<span></span>"
        }
      </div>`;

    shell.right.innerHTML = `
      <div class="catalog-head">
        <div class="catalog-tools">
          <div class="catalog-sort" role="group" aria-label="排序方式">
            <button type="button" class="catalog-sort-btn${sortMode === "recent" ? " is-active" : ""}" data-cat-sort="recent">最近</button>
            <span>/</span>
            <button type="button" class="catalog-sort-btn${sortMode === "title" ? " is-active" : ""}" data-cat-sort="title">书名</button>
            <span>/</span>
            <button type="button" class="catalog-sort-btn${sortMode === "author" ? " is-active" : ""}" data-cat-sort="author">作者</button>
          </div>
          <input type="search" class="catalog-search" id="catalog-search" placeholder="检索目录…" aria-label="检索目录" value="${e(query)}">
        </div>
        ${missingAuthors ? '<small class="study-muted" role="status">缺少作者的书目排在本组末尾，按书名排序。</small>' : ""}
      </div>
      <div class="catalog-cols" data-catalog-cols="${cols}">
        ${renderColumns(rightCols)}
      </div>
      <div class="catalog-footer">
        <div class="catalog-pager">
          ${totalPages > 1 ? `<button type="button" data-cat-page="prev" ${pageIndex <= 0 ? "disabled" : ""}>上一页</button>` : ""}
          <span data-catalog-page-indicator>${pageIndex + 1} / ${totalPages}</span>
          ${totalPages > 1 ? `<button type="button" data-cat-page="next" ${pageIndex >= totalPages - 1 ? "disabled" : ""}>下一页</button>` : ""}
        </div>
      </div>`;

    const searchInput = $("#catalog-search", shell.right);
    if (searchInput) {
      const applySearch = (value) => {
        if (value === query) return;
        query = value;
        pageIndex = 0;
        if (topSearch && topSearch.value !== query) topSearch.value = query;
        draw();
        const restored = $("#catalog-search", shell.right);
        restored?.focus();
        restored?.setSelectionRange(query.length, query.length);
      };
      searchInput.oninput = (ev) => {
        // Chromium ends composition with compositionend and no final
        // isComposing=false input, so the commit is handled below.
        if (ev.isComposing) return;
        applySearch(ev.target.value);
      };
      searchInput.addEventListener("compositionend", (ev) => {
        applySearch(ev.target.value);
      });
    }
  };

  draw();

  scope.on(shell.book, "click", (ev) => {
    const fBtn = ev.target.closest("[data-cat-filter]");
    if (fBtn) {
      filter = fBtn.dataset.catFilter;
      pageIndex = 0;
      draw();
      return;
    }
    const sBtn = ev.target.closest("[data-cat-sort]");
    if (sBtn) {
      sortMode = sBtn.dataset.catSort;
      pageIndex = 0;
      draw();
      return;
    }
    const azBtn = ev.target.closest("[data-az]");
    if (azBtn) {
      letter = letter === azBtn.dataset.az ? "" : azBtn.dataset.az;
      pageIndex = 0;
      draw();
      return;
    }
    const pBtn = ev.target.closest("[data-cat-page]");
    if (pBtn) {
      const step = pBtn.dataset.catPage === "next" ? 1 : -1;
      pageIndex = Math.max(0, pageIndex + step);
      shell.turn(step, draw);
    }
  });

  if (topSearch) {
    scope.on(topSearch, "input", () => {
      query = topSearch.value;
      pageIndex = 0;
      draw();
    });
  }

  let lastCols = columnsPerSpread();
  scope.on(window, "resize", () => {
    const nextCols = columnsPerSpread();
    if (nextCols !== lastCols) {
      lastCols = nextCols;
      pageIndex = 0;
      draw();
    }
  });
}
