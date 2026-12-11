import { $, $$, e, api, date, toast } from "./core.js";
import { sourceExcerpt } from "./source-selection.js";
import {
  collectionSource,
  createCollectionsStore,
  childScope,
} from "./collections-store.js";
import { manageCollections } from "./collections-dialogs.js";
import { mountStudyBook, renderPluginDisabledSpread } from "./study-book-shell.js";

function groupByBook(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const key = entry.bookTitle || "未分组";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  return [...groups.entries()].map(([bookTitle, items]) => ({ bookTitle, items }));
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
      ? api("/collections?kind=excerpt&limit=200", { signal: scope.signal })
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

  normalized.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

  const allowedFilters = ["all"];
  if (hasExcerpts) allowedFilters.push("excerpt");
  if (hasNotes) allowedFilters.push("note");
  if (hasBookmarks) allowedFilters.push("bookmark");

  let filter = allowedFilters.includes(initialFilter) ? initialFilter : "all";
  let pageIndex = 0;
  const PER_SPREAD = 8;

  const shell = mountStudyBook(ctx, {
    activeTab: "notes",
    bookClass: "study-book-notes",
    ariaLabel: "批注",
  });

  const renderEntryHtml = (entry, idx) => {
    const sourceAttr =
      entry.type === "bookmark"
        ? `data-bm="${e(entry.id)}"`
        : `data-jump-uid="${e(entry.uid)}"`;
    const quoteBlock = entry.quote
      ? `<div class="notes-quote-box">
          <div>${e(entry.quote)}</div>
          <div class="notes-quote-source">
            <span>${e(entry.sourceLabel)}</span>
            ${
              entry.sourceAvailable
                ? `<button type="button" class="text-button" ${sourceAttr}>回原文 →</button>`
                : "<span>原文已移除</span>"
            }
          </div>
        </div>`
      : `<div class="notes-quote-box">
          <div class="study-muted">随记</div>
          <div class="notes-quote-source">
            <span>${e(entry.sourceLabel)}</span>
            ${
              entry.sourceAvailable
                ? `<button type="button" class="text-button" ${sourceAttr}>回原文 →</button>`
                : ""
            }
          </div>
        </div>`;

    const typeTag =
      entry.type === "excerpt" ? "摘录划线" : entry.type === "note" ? "笔记" : "书签";
    return `
      <article class="notes-entry" data-entry-type="${e(entry.type)}" data-entry-uid="${e(entry.uid)}">
        ${quoteBlock}
        <div class="notes-margin">
          <div>${entry.body ? e(entry.body) : `<span class="study-muted">${typeTag}</span>`}</div>
          <div class="notes-margin-foot">
            <span>${e(date(entry.createdAt))}</span>
            <button type="button" class="text-button" data-delete-uid="${e(entry.uid)}">删除</button>
          </div>
        </div>
      </article>`;
  };

  const renderSectionsHtml = (entries) => {
    if (!entries.length) {
      return '<p class="study-muted">阅读时选中原文划线、写下笔记或添加书签，会整理在这里。</p>';
    }
    const groups = groupByBook(entries);
    return groups
      .map(
        (g) => `
        <section class="notes-book-section">
          <div class="notes-book-head">
            <h3>${e(g.bookTitle)}</h3>
            <span>共 ${g.items.length} 条</span>
          </div>
          ${g.items.map((item, i) => renderEntryHtml(item, i)).join("")}
        </section>`,
      )
      .join("");
  };

  const draw = () => {
    const filtered =
      filter === "all" ? normalized : normalized.filter((x) => x.type === filter);
    const totalPages = Math.max(1, Math.ceil(filtered.length / PER_SPREAD));
    pageIndex = Math.min(pageIndex, totalPages - 1);
    const pageItems = filtered.slice(pageIndex * PER_SPREAD, (pageIndex + 1) * PER_SPREAD);
    const splitAt = Math.ceil(pageItems.length / 2);
    const leftItems = pageItems.slice(0, splitAt);
    const rightItems = pageItems.slice(splitAt);

    const filterButtons = [
      { id: "all", label: "全部", count: normalized.length, enabled: true },
      {
        id: "excerpt",
        label: "摘录划线",
        count: normalized.filter((x) => x.type === "excerpt").length,
        enabled: hasExcerpts,
      },
      {
        id: "note",
        label: "笔记",
        count: normalized.filter((x) => x.type === "note").length,
        enabled: hasNotes,
      },
      {
        id: "bookmark",
        label: "书签",
        count: normalized.filter((x) => x.type === "bookmark").length,
        enabled: hasBookmarks,
      },
    ]
      .filter((f) => f.enabled)
      .map(
        (f) =>
          `<button type="button" class="notes-filter-btn${filter === f.id ? " is-active" : ""}" data-notes-filter="${f.id}"><span>${f.label}</span><span>${f.count}</span></button>`,
      )
      .join("");

    shell.left.innerHTML = `
      <div class="notes-left-grid">
        <aside class="notes-rail" aria-label="批注筛选">
          <div class="study-page-kicker">批注</div>
          <div class="notes-rail-count">全部 ${normalized.length} 条</div>
          ${filterButtons}
          <div class="notes-rail-tools">
            ${hasNotes && ctx.enabled("export") ? '<a class="button" href="/api/export/notes.md" download>导出 Markdown</a>' : ""}
            ${hasExcerpts ? '<button type="button" data-notes-manage>资料管理 ⋯</button>' : ""}
          </div>
        </aside>
        <div id="notes-list">${renderSectionsHtml(leftItems)}</div>
      </div>`;

    shell.right.innerHTML = `
      <div class="notes-right-list">${rightItems.length ? renderSectionsHtml(rightItems) : ""}</div>
      <div class="catalog-footer">
        <div class="catalog-pager">
          ${totalPages > 1 ? `<button type="button" data-notes-page="prev" ${pageIndex <= 0 ? "disabled" : ""}>上一页</button>` : ""}
          <span>${pageIndex + 1} / ${totalPages}</span>
          ${totalPages > 1 ? `<button type="button" data-notes-page="next" ${pageIndex >= totalPages - 1 ? "disabled" : ""}>下一页</button>` : ""}
        </div>
      </div>`;
  };

  draw();

  scope.on(shell.book, "click", async (ev) => {
    const fBtn = ev.target.closest("[data-notes-filter]");
    if (fBtn) {
      filter = fBtn.dataset.notesFilter;
      pageIndex = 0;
      draw();
      return;
    }
    const pBtn = ev.target.closest("[data-notes-page]");
    if (pBtn) {
      pageIndex = Math.max(0, pageIndex + (pBtn.dataset.notesPage === "next" ? 1 : -1));
      draw();
      return;
    }
    const manageBtn = ev.target.closest("[data-notes-manage]");
    if (manageBtn) {
      const store = createCollectionsStore();
      const dialogScope = childScope(store.scope, scope);
      scope.cleanup(() => store.dispose());
      manageCollections(ctx, store, dialogScope);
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
      if (entry) ctx.jump(entry.docId, entry.anchor);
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
