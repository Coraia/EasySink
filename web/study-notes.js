import { $, e, api, date, toast } from "./core.js";
import { sourceExcerpt } from "./source-selection.js";
import {
  collectionSource,
  createCollectionsStore,
} from "./collections-store.js";
import { manageCollections } from "./collections-dialogs.js";
import { fetchStudyCollections, jumpToCollection, libraryIsEmpty } from "./study-api.js";
import {
  mountStudyBook,
  renderEmptyShelfSpread,
  renderPluginDisabledSpread,
} from "./study-book-shell.js";

// Chapters of one book share a section; standalone articles group by document.
function groupKey(entry) {
  if (entry.bookId != null) return `book:${entry.bookId}`;
  if (entry.docId != null) return `doc:${entry.docId}`;
  const source = entry.raw.source_identity;
  return `snapshot:${source?.fingerprint || source?.text_sha256 || entry.uid}`;
}

function groupByBook(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const key = groupKey(entry);
    if (!groups.has(key)) groups.set(key, { key, bookTitle: entry.bookTitle, items: [] });
    groups.get(key).items.push(entry);
  }
  return [...groups.values()];
}

// Under a book's heading the source only needs the chapter.
function sourceWithinBook(entry) {
  if (entry.sourceLabel === entry.bookTitle) return "";
  const prefix = `${entry.bookTitle} · `;
  return entry.sourceLabel.startsWith(prefix)
    ? entry.sourceLabel.slice(prefix.length)
    : entry.sourceLabel;
}

export async function renderStudyNotes(ctx, scope, { initialFilter = "all" } = {}) {
  const hasExcerpts = ctx.enabled("collections");
  const hasNotes = ctx.enabled("notes");
  const hasBookmarks = ctx.enabled("bookmarks");

  if (!hasExcerpts && !hasNotes && !hasBookmarks) {
    renderPluginDisabledSpread(ctx, {
      activeTab: "notes",
      kicker: "批注",
      heading: "这个功能已关闭",
      detail: "批注相关功能已关闭。可在设置中重新开启，原来的数据仍在。",
    });
    return;
  }

  const [excerptsRes, notesRes, bookmarksRes] = await Promise.all([
    hasExcerpts
      ? fetchStudyCollections("excerpt", { signal: scope.signal })
      : Promise.resolve({ items: [] }),
    hasNotes ? api("/notes", { signal: scope.signal }) : Promise.resolve([]),
    hasBookmarks ? api("/bookmarks", { signal: scope.signal }) : Promise.resolve([]),
  ]);
  if (scope.signal.aborted) return;

  const normalized = [];
  for (const item of Array.isArray(excerptsRes?.items) ? excerptsRes.items : []) {
    if (item.kind === "word") continue; // Strictly exclude saved words (owned by A4)
    normalized.push({
      uid: `excerpt:${item.id}`,
      type: "excerpt",
      id: item.id,
      revision: item.revision,
      docId: item.doc_id,
      bookId: item.book_id ?? null,
      bookTitle: item.book_title || item.title || "摘录划线",
      sourceLabel: collectionSource(item),
      quote: item.quote || "",
      body: item.my_meaning || "",
      anchor: item.anchor || null,
      createdAt: item.created_at || "",
      sourceAvailable: true,
      raw: item,
    });
  }
  for (const n of Array.isArray(notesRes) ? notesRes : []) {
    normalized.push({
      uid: `note:${n.id}`,
      type: "note",
      id: n.id,
      docId: n.doc_id,
      bookId: n.book_id ?? null,
      bookTitle: n.book_title || n.title || "笔记",
      sourceLabel: n.title || "笔记",
      quote: n.quote ? sourceExcerpt(n.quote) : "",
      body: n.body || "",
      anchor: n.anchor || (n.quote ? { quote: n.quote } : null),
      createdAt: n.created_at || "",
      sourceAvailable: n.source_available !== false,
      raw: n,
    });
  }
  for (const b of Array.isArray(bookmarksRes) ? bookmarksRes : []) {
    normalized.push({
      uid: `bookmark:${b.id}`,
      type: "bookmark",
      id: b.id,
      docId: b.doc_id,
      bookId: b.book_id ?? null,
      bookTitle: b.book_title || b.title || "书签",
      sourceLabel: b.title || "书签",
      quote: sourceExcerpt(b.label || "书签位置"),
      body: "",
      anchor: b.anchor || { ratio: b.scroll_ratio },
      createdAt: b.created_at || "",
      sourceAvailable: true,
      raw: b,
    });
  }

  normalized.sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
  if (!normalized.length && (await libraryIsEmpty({ signal: scope.signal }))) {
    renderEmptyShelfSpread(ctx, scope, {
      activeTab: "notes",
      kicker: "批注",
      detail: "读书时划下的句子、写下的笔记和书签，会按书整理在这里。",
    });
    return;
  }
  if (scope.signal.aborted) return;

  const allowedFilters = ["all"];
  if (hasExcerpts) allowedFilters.push("excerpt");
  if (hasNotes) allowedFilters.push("note");
  if (hasBookmarks) allowedFilters.push("bookmark");

  let filter = allowedFilters.includes(initialFilter) ? initialFilter : "all";
  let selected = null;
  let sort = "recent";
  let query = "";
  let indexPage = 0;
  let pageIndex = 0;
  const PER_SPREAD = 8;

  const shell = mountStudyBook(ctx, {
    activeTab: "notes",
    bookClass: "study-book-notes",
    ariaLabel: "批注",
  });

  const renderEntryHtml = (entry, num, { showBook = false } = {}) => {
    const sourceAttr =
      entry.type === "bookmark"
        ? `data-bm="${e(entry.id)}"`
        : `data-jump-uid="${e(entry.uid)}"`;
    const short = entry.quote.length <= 24 && entry.body;
    const typeTag =
      entry.type === "excerpt" ? "摘录划线" : entry.type === "note" ? "笔记" : "书签";
    const within = sourceWithinBook(entry);
    const sourceLabel = showBook
      ? within && within !== entry.bookTitle
        ? `${entry.bookTitle} · ${within}`
        : entry.bookTitle
      : within;
    return `
      <article class="notes-entry${short ? " is-short" : ""}" data-entry-type="${e(entry.type)}" data-entry-uid="${e(entry.uid)}">
        <span class="notes-entry-num">${num}.</span>
        <div class="notes-entry-quote-col">
          <div class="notes-quote-box">${entry.quote ? e(entry.quote) : '<span class="study-muted">随记</span>'}</div>
          <div class="notes-quote-source">
            <span>${e(sourceLabel)}</span>
            ${entry.sourceAvailable
              ? `<button type="button" class="text-button" ${sourceAttr}>回原文 →</button>`
              : "<span>原文已移除</span>"}
          </div>
        </div>
        <div class="notes-margin">
          <div>${entry.body ? e(entry.body) : `<span class="study-muted">${typeTag}</span>`}</div>
          <div class="notes-margin-foot">
            <button type="button" class="text-button" data-delete-uid="${e(entry.uid)}">删除</button>
            <span class="notes-margin-date">${e(date(entry.createdAt))}</span>
          </div>
        </div>
      </article>`;
  };

  const renderSummary = (group, { sparse = false } = {}) => {
    const latest = group.items[0];
    const counts = [];
    const exCount = group.items.filter((x) => x.type === "excerpt").length;
    const noteCount = group.items.filter((x) => x.type === "note").length;
    const bmCount = group.items.filter((x) => x.type === "bookmark").length;
    if (exCount) counts.push(`摘录 ${exCount}`);
    if (noteCount) counts.push(`笔记 ${noteCount}`);
    if (bmCount) counts.push(`书签 ${bmCount}`);
    return `<button class="notes-summary${sparse ? " is-sparse" : ""}" type="button" data-notes-book="${e(group.key)}">
      <div class="notes-summary-head">
        <strong>${e(group.bookTitle)}</strong>
        <span>共 ${group.items.length} 条</span>
      </div>
      <span class="notes-summary-excerpt">${e(latest.body || latest.quote || "随记")}</span>
      <small class="notes-summary-date">${sparse && counts.length ? `${e(counts.join(" · "))} · ` : ""}最近批注 ${e(date(latest.createdAt))}</small>
    </button>`;
  };

  const draw = () => {
    const q = query.trim().toLowerCase();
    const searching = Boolean(q);
    const scopeEntries = selected ? normalized.filter(entry => groupKey(entry) === selected) : normalized;
    const queryEntries = searching
      ? scopeEntries.filter((entry) =>
          `${entry.quote || ""} ${entry.body || ""} ${entry.bookTitle || ""} ${entry.chapter || ""}`
            .toLowerCase()
            .includes(q),
        )
      : scopeEntries;
    const filtered = filter === "all" ? queryEntries : queryEntries.filter(entry => entry.type === filter);
    const streamMode = Boolean(selected || searching);
    const groups = streamMode ? [] : groupByBook(filtered);
    if (sort === "title") groups.sort((a, b) => a.bookTitle.localeCompare(b.bookTitle, "zh"));
    if (sort === "count") groups.sort((a, b) => b.items.length - a.items.length);
    const sparseBooks = !streamMode && groups.length >= 1 && groups.length <= 3;
    const rows = streamMode ? filtered : groups;
    const totalPages = Math.max(1, Math.ceil(rows.length / PER_SPREAD));
    pageIndex = Math.min(pageIndex, totalPages - 1);
    const pageItems = rows.slice(pageIndex * PER_SPREAD, (pageIndex + 1) * PER_SPREAD);
    const splitAt = Math.ceil(pageItems.length / 2);
    const renderPage = (entries, left, startNum) => {
      if (!left && !entries.length) {
        if (!streamMode && pageItems.length === 1) {
          const only = pageItems[0];
          const previews = only.items.slice(0, 3);
          return `<section class="notes-sparse-preview" aria-label="近期批注摘录">
            <div class="notes-book-head">
              <h3>近期摘录 · ${e(only.bookTitle)}</h3>
              <button type="button" class="text-button" data-notes-open="${e(only.key)}">查看全部 ${only.items.length} 条 →</button>
            </div>
            ${previews
              .map(
                (item) => `<div class="notes-sparse-card">
                  ${item.quote ? `<p class="notes-sparse-quote">“${e(item.quote)}”</p>` : ""}
                  ${item.body ? `<p class="notes-sparse-body">${e(item.body)}</p>` : ""}
                </div>`,
              )
              .join("")}
          </section>`;
        }
        return "";
      }
      if (!streamMode) {
        return entries.map((group) => renderSummary(group, { sparse: sparseBooks })).join("") ||
          '<p class="study-muted">阅读时选中原文划线、写下笔记或添加书签，会整理在这里。</p>';
      }
      if (searching && !selected) {
        return `<section class="notes-book-section">
          ${left ? `<div class="notes-book-head"><h3>检索结果${pageIndex ? '<span class="notes-book-cont">（续）</span>' : ""}</h3><span>共 ${filtered.length} 条</span></div>` : ""}
          ${entries.map((entry, idx) => renderEntryHtml(entry, startNum + idx, { showBook: true })).join("") || '<p class="study-muted">没有找到匹配的批注。</p>'}
        </section>`;
      }
      return `<section class="notes-book-section">
        <div class="notes-book-head">
          <h3>${e(scopeEntries[0].bookTitle)}${left && pageIndex ? '<span class="notes-book-cont">（续）</span>' : ""}</h3>
          <span>共 ${filtered.length} 条</span>
        </div>
        ${entries.map((entry, idx) => renderEntryHtml(entry, startNum + idx)).join("") || '<p class="study-muted">本书暂无此类批注。</p>'}
      </section>`;
    };
    const searchBox = `<div class="catalog-search-wrap notes-search-wrap">
      <input type="search" class="catalog-search notes-search" id="notes-search" placeholder="检索批注…" aria-label="检索批注" value="${e(query)}">
      <svg class="catalog-search-icon" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="11" cy="11" r="7" stroke="currentColor" stroke-width="1.5" fill="none" />
        <path d="M20 20l-3.5-3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
      </svg>
    </div>`;
    const toolbar = selected
      ? `<div class="notes-toolbar"><button class="text-button" data-notes-back>← 返回全部书籍</button>${searchBox}</div>`
      : `<div class="notes-toolbar"><div class="catalog-sort" role="group" aria-label="批注排序">
          ${[["recent", "最近批注"], ["title", "书名"], ["count", "数量"]].map(([key, label]) =>
            `<button class="catalog-sort-btn${key === sort ? " is-active" : ""}" data-notes-sort="${key}">${label}</button>`).join("")}
        </div>${searchBox}</div>`;

    const filterButtons = [
      { id: "all", label: "全部", count: queryEntries.length, enabled: true },
      {
        id: "excerpt",
        label: "摘录划线",
        count: queryEntries.filter((x) => x.type === "excerpt").length,
        enabled: hasExcerpts,
      },
      {
        id: "note",
        label: "笔记",
        count: queryEntries.filter((x) => x.type === "note").length,
        enabled: hasNotes,
      },
      {
        id: "bookmark",
        label: "书签",
        count: queryEntries.filter((x) => x.type === "bookmark").length,
        enabled: hasBookmarks,
      },
    ]
      .filter((f) => f.enabled)
      .map(
        (f) =>
          `<button type="button" class="notes-filter-btn${filter === f.id ? " is-active" : ""}" data-notes-filter="${f.id}"><span>${f.label}</span> <span>${f.count}</span></button>`,
      )
      .join("");

    shell.left.innerHTML = `
      <div class="notes-left-grid">
        <aside class="notes-rail" aria-label="批注筛选">
          <div class="study-page-kicker">批注</div>
          <div class="notes-rail-count">${selected ? "本书" : searching ? "全库检索" : `${groups.length} 本`} · ${filtered.length} 条</div>
          ${filterButtons}
          <div class="notes-rail-tools">
            ${hasNotes && ctx.enabled("export") ? '<a class="button" href="/api/export/notes.md" download>导出 Markdown</a>' : ""}
            ${hasExcerpts ? '<button type="button" data-notes-manage>资料管理 ⋯</button>' : ""}
          </div>
        </aside>
        <div id="notes-list">${toolbar}${renderPage(pageItems.slice(0, splitAt), true, pageIndex * PER_SPREAD + 1)}</div>
      </div>`;

    shell.right.innerHTML = `
      <div class="notes-right-list">${renderPage(pageItems.slice(splitAt), false, pageIndex * PER_SPREAD + splitAt + 1)}</div>
      <div class="catalog-footer">
        <div class="catalog-pager">
          ${totalPages > 1 ? `<button type="button" data-notes-page="prev" ${pageIndex <= 0 ? "disabled" : ""}>上一页</button>` : ""}
          <span>${pageIndex + 1} / ${totalPages}</span>
          ${totalPages > 1 ? `<button type="button" data-notes-page="next" ${pageIndex >= totalPages - 1 ? "disabled" : ""}>下一页</button>` : ""}
        </div>
      </div>`;

    const searchInput = $("#notes-search", shell.left);
    if (searchInput) {
      const applySearch = (value) => {
        if (value === query) return;
        query = value;
        pageIndex = 0;
        draw();
        const restored = $("#notes-search", shell.left);
        restored?.focus();
        restored?.setSelectionRange(query.length, query.length);
      };
      searchInput.oninput = (ev) => {
        if (ev.isComposing) return;
        applySearch(ev.target.value);
      };
      searchInput.addEventListener("compositionend", (ev) => {
        applySearch(ev.target.value);
      });
    }
  };

  draw();

  let collectionsStore = null;
  scope.cleanup(() => collectionsStore?.dispose());

  scope.on(shell.book, "click", async (ev) => {
    const book = ev.target.closest("[data-notes-book], [data-notes-open]");
    if (book) {
      indexPage = pageIndex;
      pageIndex = 0;
      selected = book.dataset.notesBook || book.dataset.notesOpen;
      shell.turn(1, draw);
      return;
    }
    if (ev.target.closest("[data-notes-back]")) {
      selected = null;
      pageIndex = indexPage;
      shell.turn(-1, draw);
      return;
    }
    const order = ev.target.closest("[data-notes-sort]");
    if (order) {
      sort = order.dataset.notesSort;
      pageIndex = 0;
      draw();
      return;
    }
    const fBtn = ev.target.closest("[data-notes-filter]");
    if (fBtn) {
      filter = fBtn.dataset.notesFilter;
      indexPage = 0;
      pageIndex = 0;
      draw();
      return;
    }
    const pBtn = ev.target.closest("[data-notes-page]");
    if (pBtn) {
      const step = pBtn.dataset.notesPage === "next" ? 1 : -1;
      pageIndex = Math.max(0, pageIndex + step);
      shell.turn(step, draw);
      return;
    }
    const manageBtn = ev.target.closest("[data-notes-manage]");
    if (manageBtn) {
      collectionsStore ??= createCollectionsStore();
      manageCollections(collectionsStore, scope, { selected: [] });
      return;
    }
    const bmBtn = ev.target.closest("[data-bm]");
    if (bmBtn) {
      const entry = normalized.find(
        (x) => x.type === "bookmark" && String(x.id) === bmBtn.dataset.bm,
      );
      if (entry) ctx.jump(entry.docId, entry.anchor);
      return;
    }
    const jumpBtn = ev.target.closest("[data-jump-uid]");
    if (jumpBtn) {
      const entry = normalized.find((x) => x.uid === jumpBtn.dataset.jumpUid);
      if (entry?.type === "excerpt") {
        try {
          await jumpToCollection(ctx, entry.id, scope.signal);
        } catch (err) {
          if (!scope.signal.aborted) toast(err.message, { error: true });
        }
      } else if (entry) ctx.jump(entry.docId, entry.anchor);
      return;
    }
    const delBtn = ev.target.closest("[data-delete-uid]");
    if (delBtn) {
      const entry = normalized.find((x) => x.uid === delBtn.dataset.deleteUid);
      if (!entry || delBtn.disabled) return;
      delBtn.disabled = true;
      try {
        if (entry.type === "note") {
          await api(`/notes/${entry.id}`, { method: "DELETE" });
        } else if (entry.type === "bookmark") {
          await api(`/bookmarks/${entry.id}`, { method: "DELETE" });
        } else if (entry.type === "excerpt") {
          await api(
            `/collections/${encodeURIComponent(entry.id)}?revision=${encodeURIComponent(entry.revision)}`,
            { method: "DELETE" },
          );
        }
        if (scope.signal.aborted) return;
        const idx = normalized.indexOf(entry);
        if (idx >= 0) normalized.splice(idx, 1);
        if (selected && !normalized.some(x => groupKey(x) === selected)) {
          selected = null;
          pageIndex = indexPage;
        }
        draw();
        toast("已删除");
      } catch (err) {
        if (!scope.signal.aborted) {
          toast(err.message, { error: true });
          delBtn.disabled = false;
        }
      }
    }
  });
}
