import { $, e, local } from "./core.js";
import { fetchCatalog, pdfReadingDocument } from "./study-api.js";
import { mountStudyBook, renderEmptyShelfSpread } from "./study-book-shell.js";
import { watchPDFImport } from "./plugins/pdf-import-progress.js";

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

function metadata(item) {
  const pages = item.pdf?.page_count ?? item.page_count;
  const author = item.author?.trim();
  const details = item.details
    ? `<a href="${e(item.details)}" class="catalog-details${item.attention ? " needs-attention" : ""}" aria-label="${e(item.title)} 处理详情">${item.attention ? "处理异常 · 详情" : "详情"}</a>`
    : "";
  if (!author && !(pages > 0) && !details) {
    const kind = item.is_pdf ? "PDF" : item.item_type === "book" ? "EPUB" : "文章";
    return `<span class="catalog-entry-kind">${kind}</span>`;
  }
  return `${author ? `<span title="${e(author)}">${e(author)}</span>` : ""}${pages > 0 ? `<span>${pages} 页</span>` : ""}${details}`;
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

function rowsPerColumn() {
  return Math.max(4, Math.min(9, Math.floor((window.innerHeight - 290) / 80)));
}

export async function renderStudyCatalog(ctx, scope, { initialQuery = "" } = {}) {
  const { items: rawItems, archived } = await fetchCatalog(ctx, { signal: scope.signal });
  if (scope.signal.aborted) return;
  if (!rawItems.length && !archived.length) {
    renderEmptyShelfSpread(ctx, scope, {
      activeTab: "catalog",
      kicker: "书架",
      detail: "放进来的书与文章会按在读、未读、读完分部排在这里。",
    });
    return;
  }

  const items = rawItems.map(item => {
    const entry = { ...item, href: itemHref(ctx, item) };
    if (!item.is_pdf) return entry;
    const pid = item.pdf?.book_id ?? item.book_id ?? item.id;
    entry.cardKey = `pdf-${pid}`;
    entry.details = `#/pdf-status/${encodeURIComponent(pid)}`;
    watchPDFImport(item, scope, (next, { stale }) => {
      entry.pdf = next.pdf;
      entry.chapters = next.chapters;
      entry.href = itemHref(ctx, entry);
      const task = next.pdf?.task || next.task;
      entry.attention = stale || next.pdf?.bridge_error || task?.error ||
        ["failed", "partial", "interrupted"].includes(task?.state) ||
        task?.metrics?.conversion_metrics?.failed_pages > 0;
      const node = ctx.root.querySelector(`[data-card-key="${entry.cardKey}"]`);
      if (!node) return;
      node.querySelector("[data-card-open]").href = entry.href;
      node.querySelector("[data-card-subtitle]").innerHTML = metadata(entry);
    });
    return entry;
  });

  const archive = archived.map(item => ({
    ...item, href: `#/read/${item.id}`, reading_state: "archived",
  }));

  const topSearch = $("#shelf-search");
  let filter = "all"; // all | reading | unread | finished | archived
  let sortMode = "recent"; // recent | title | author
  let query = initialQuery || topSearch?.value?.trim() || "";
  let letter = "";
  let pageIndex = 0;

  const shell = mountStudyBook(ctx, {
    activeTab: "catalog",
    bookClass: "study-book-catalog",
    ariaLabel: "书架",
  });

  const buildParts = () => {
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

    const parts = [
      { key: "reading", title: "第一部 · 在读" },
      { key: "unread", title: "第二部 · 未读" },
      { key: "finished", title: "第三部 · 读完" },
      { key: "archived", title: "归档" },
    ];
    return parts.map(part => {
      const source = part.key === "archived" ? archive : items;
      const selected = filter === "all" ? part.key !== "archived" : filter === part.key;
      const entries = selected ? source.filter(x => x.reading_state === part.key && matches(x)) : [];
      return { ...part, entries: sortItems(entries, sortMode) };
    });
  };

  const renderEntry = (item, num) => {
    let stateHtml = "";
    if (item.reading_state === "reading") {
      stateHtml = `<span class="catalog-entry-state">${Math.max(1, item.progress_percent || 0)}%</span>`;
    } else if (item.reading_state === "finished") {
      stateHtml = '<span class="catalog-entry-state is-done" aria-label="已读完">✓</span>';
    }
    const title = `
      <div class="catalog-entry-top">
        <span class="catalog-entry-num">${num}.</span>
        <span class="catalog-entry-line">
          <span class="catalog-entry-title" title="${e(item.title)}">${e(item.title)}</span>
          <span class="catalog-entry-dots" aria-hidden="true"></span>
          ${stateHtml}
        </span>
      </div>`;
    const sub = `<div class="catalog-entry-sub" data-card-subtitle>${metadata(item)}</div>`;
    const attrs = `class="catalog-entry" data-catalog-state="${e(item.reading_state)}"`;
    if (item.cardKey) {
      return `<article ${attrs} data-card-key="${e(item.cardKey)}">
        <a data-card-open href="${e(item.href)}">${title}</a>${sub}</article>`;
    }
    return `<a ${attrs} href="${e(item.href)}">${title}${sub}</a>`;
  };

  const draw = () => {
    const counts = {
      all: items.length,
      reading: items.filter((x) => x.reading_state === "reading").length,
      unread: items.filter((x) => x.reading_state === "unread").length,
      finished: items.filter((x) => x.reading_state === "finished").length,
    };

    const cols = columnsPerSpread();
    const rows = rowsPerColumn();
    const capacity = rows * Math.max(1, cols / 2);
    const parts = buildParts();
    const missingAuthors = sortMode === "author" &&
      parts.some(part => part.entries.some(item => !item.author?.trim()));
    const spreads = [];
    const [reading, unread, finished] = parts;
    if (filter === "all") {
      for (let i = 0; i < Math.max(reading.entries.length, unread.entries.length); i += capacity) {
        spreads.push([[reading, i], [unread, i]]);
      }
    }
    const separate = filter === "all" ? finished : parts.find(part => part.key === filter);
    for (let i = 0; i < separate.entries.length; i += capacity * 2) {
      spreads.push([[separate, i], [separate, i + capacity]]);
    }
    const totalPages = Math.max(1, spreads.length);
    pageIndex = Math.min(pageIndex, totalPages - 1);
    const renderPage = (side) => {
      if (!spreads.length) return side ? "" :
        `<p class="study-muted">${query || letter ? "没有找到匹配的书目。" : "这里还没有书目。"}</p>`;
      const [part, start] = spreads[pageIndex][side];
      const entries = part.entries.slice(start, start + capacity);
      if (!entries.length && start > 0) return "";
      const columns = [];
      for (let i = 0; i < entries.length; i += rows) {
        const column = entries.slice(i, i + rows).map((item, j) => renderEntry(item, start + i + j + 1));
        columns.push(`<div class="catalog-col">${column.join("")}</div>`);
      }
      return `<div class="catalog-part-head" data-catalog-part="${part.key}">${part.title}${start ? "（续）" : ""}</div>
        <div class="catalog-cols" data-catalog-cols="${cols}">${columns.join("") || '<p class="study-muted">暂无书目</p>'}</div>`;
    };

    shell.left.innerHTML = `
      <div class="catalog-head">
        <div class="catalog-head-left">
          <h1 class="catalog-title">书架</h1>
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
        <div class="catalog-section">${renderPage(0)}</div>
      </div>
      <div class="catalog-footer">
        ${
          archived.length > 0
            ? filter === "archived"
              ? '<button type="button" class="text-button" data-cat-filter="all">← 返回书架</button>'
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
          <span class="catalog-tools-sep" aria-hidden="true"></span>
          <div class="catalog-search-wrap">
            <input type="search" class="catalog-search" id="catalog-search" placeholder="检索目录…" aria-label="检索书架" value="${e(query)}">
            <svg class="catalog-search-icon" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="11" cy="11" r="7" stroke="currentColor" stroke-width="1.5" fill="none" />
              <path d="M20 20l-3.5-3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
            </svg>
          </div>
        </div>
      </div>
      ${missingAuthors ? '<div class="catalog-sort-note" role="status">缺少作者的书目排在本组末尾，按书名排序。</div>' : ""}
      <div class="catalog-section">${renderPage(1)}</div>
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

  const layout = () => `${columnsPerSpread()}:${rowsPerColumn()}`;
  let lastLayout = layout();
  scope.on(window, "resize", () => {
    const nextLayout = layout();
    if (nextLayout !== lastLayout) {
      lastLayout = nextLayout;
      pageIndex = 0;
      draw();
    }
  });
}
