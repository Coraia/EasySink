import { $, $$, e, local, api } from "./core.js";
import {
  fetchCatalog,
  fetchVocabularyWords,
  fetchStudyCollections,
  jumpToCollection,
  pdfReadingDocument,
} from "./study-api.js";
import { mountBookSourceSearch } from "./book-source-search.js";

const RECENT_KEY = "study-search-recent";
const MAX_RECENT = 6;

const DISCOVERY_PICKS = [
  { query: "Systematic Theology Berkhof", title: "Systematic Theology", author: "Louis Berkhof", tag: "经典神学" },
  { query: "Pride and Prejudice", title: "Pride and Prejudice", author: "Jane Austen", tag: "精排文学" },
  { query: "Meditations Marcus Aurelius", title: "Meditations", author: "Marcus Aurelius", tag: "古典哲学" },
  { query: "Walden Thoreau", title: "Walden", author: "Henry David Thoreau", tag: "散文名著" },
  { query: "Crime and Punishment", title: "Crime and Punishment", author: "Fyodor Dostoevsky", tag: "世界经典" },
  { query: "The Art of War", title: "The Art of War", author: "Sun Tzu", tag: "短篇精读" },
];

function saveRecent(q) {
  const clean = String(q || "").trim();
  if (clean.length < 2) return;
  const prev = Array.isArray(local.get(RECENT_KEY, [])) ? local.get(RECENT_KEY, []) : [];
  const next = [clean, ...prev.filter((item) => item.toLowerCase() !== clean.toLowerCase())].slice(0, MAX_RECENT);
  local.set(RECENT_KEY, next);
}

function shelfItemHref(ctx, item) {
  if (item.item_type === "book") {
    if (item.source === "external") return `#/book/${item.book_id}`;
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

export async function renderStudySearch(ctx, scope, { initialQuery = "", from = "now", replaceBookId = null } = {}) {
  const defaultScope =
    from === "vocabulary" ? "vocabulary"
      : from === "notes" ? "notes"
      : from === "discover" ? "discover"
      : "all";
  let activeScope = defaultScope;
  let query = String(initialQuery || "").trim();
  const returnHref =
    from === "library" ? "#/library"
      : from === "vocabulary" ? "#/vocabulary"
      : from === "notes" ? "#/notes"
      : from === "profile" ? "#/profile"
      : "#/";

  ctx.root.innerHTML = `<section class="study-search-page" data-study-search-page aria-label="搜索与发现">
    <header class="study-search-bar">
      <a class="study-search-back" href="${e(returnHref)}" aria-label="返回">←</a>
      <div class="study-search-input-wrap">
        <svg class="study-search-icon" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="11" cy="11" r="7" stroke="currentColor" stroke-width="1.6" fill="none" />
          <path d="M20 20l-3.5-3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
        </svg>
        <input type="search" id="study-search-input" placeholder="搜书名、作者或笔记…" aria-label="搜索书房与公版书库" value="${e(query)}" autocomplete="off" />
        <button type="button" id="study-search-clear" class="study-search-clear" aria-label="清空搜索"${query ? "" : " hidden"}>×</button>
      </div>
      <button type="button" id="study-search-submit" class="study-search-submit">搜索</button>
    </header>
    <nav class="study-search-scopes" role="tablist" aria-label="搜索范围">
      ${[
        ["all", "全部"],
        ["shelf", "我的书架"],
        ["discover", "公版书库"],
        ["vocabulary", "词汇"],
        ["notes", "笔记"],
      ]
        .map(
          ([id, label]) =>
            `<button type="button" role="tab" class="study-search-scope${activeScope === id ? " is-active" : ""}" data-search-scope="${id}" aria-selected="${activeScope === id}">${label}</button>`,
        )
        .join("")}
    </nav>
    <div class="study-search-body">
      <div id="study-search-empty"></div>
      <div id="study-search-local" hidden></div>
      <div id="study-search-remote-wrap" hidden>
        <div id="study-search-remote-slot"></div>
      </div>
    </div>
  </section>`;

  const input = $("#study-search-input", ctx.root);
  const clearBtn = $("#study-search-clear", ctx.root);
  const submitBtn = $("#study-search-submit", ctx.root);
  const emptyEl = $("#study-search-empty", ctx.root);
  const localEl = $("#study-search-local", ctx.root);
  const remoteWrap = $("#study-search-remote-wrap", ctx.root);
  const remoteSlot = $("#study-search-remote-slot", ctx.root);

  // Load local data once in the background so local search renders instantaneously.
  let localCatalog = [];
  let localVocab = [];
  let localNotes = [];
  let localReady = false;

  const loadLocalData = async () => {
    const [catRes, vocabRes, excRes, notesRes] = await Promise.all([
      fetchCatalog(ctx, { signal: scope.signal }).catch(() => ({ items: [] })),
      ctx.enabled("collections")
        ? fetchVocabularyWords({ all: true, signal: scope.signal }).catch(() => ({ items: [] }))
        : Promise.resolve({ items: [] }),
      ctx.enabled("collections")
        ? fetchStudyCollections("excerpt", { signal: scope.signal }).catch(() => ({ items: [] }))
        : Promise.resolve({ items: [] }),
      ctx.enabled("notes")
        ? api("/notes", { signal: scope.signal }).catch(() => [])
        : Promise.resolve([]),
    ]);
    if (scope.signal.aborted) return;
    localCatalog = Array.isArray(catRes?.items) ? catRes.items : [];
    localVocab = Array.isArray(vocabRes?.items) ? vocabRes.items : [];
    const noteItems = [];
    for (const ex of Array.isArray(excRes?.items) ? excRes.items : []) {
      if (ex.kind === "word") continue;
      noteItems.push({
        id: ex.id,
        title: ex.book_title || ex.title || "摘录",
        quote: ex.quote || "",
        body: ex.my_meaning || "",
        docId: ex.doc_id,
        anchor: ex.anchor || null,
        raw: ex,
      });
    }
    for (const n of Array.isArray(notesRes) ? notesRes : []) {
      noteItems.push({
        id: n.id,
        title: n.book_title || n.title || "笔记",
        quote: n.quote || "",
        body: n.body || "",
        docId: n.doc_id,
        anchor: n.anchor || null,
        raw: n,
      });
    }
    localNotes = noteItems;
    localReady = true;
    if (query) renderLocalResults();
  };

  let remoteMounted = false;
  const ensureRemoteMounted = () => {
    if (remoteMounted) return;
    remoteMounted = true;
    mountBookSourceSearch(remoteSlot, ctx, null, scope, {
      initialQuery: query,
      replaceBookId,
    });
    // Hide the duplicate inner search bar so our page header search bar is the single input.
    const innerBar = remoteSlot.querySelector(".book-source-bar");
    const innerPicks = remoteSlot.querySelector("#book-search-picks");
    if (innerBar) innerBar.hidden = true;
    if (innerPicks) innerPicks.hidden = true;
  };

  const triggerRemoteSearch = (q) => {
    if (!q || q.length < 2) return;
    ensureRemoteMounted();
    const innerInput = remoteSlot.querySelector("#book-search-input");
    const innerBtn = remoteSlot.querySelector("#book-search-btn");
    if (innerInput) {
      innerInput.value = q;
      innerInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    innerBtn?.click();
  };

  const renderEmptyState = () => {
    const recents = Array.isArray(local.get(RECENT_KEY, [])) ? local.get(RECENT_KEY, []) : [];
    emptyEl.innerHTML = `
      ${
        recents.length
          ? `<section class="study-search-section">
              <div class="study-search-section-head">
                <h2>最近搜索</h2>
                <button type="button" class="study-search-text-btn" id="study-search-clear-recent">清空</button>
              </div>
              <div class="study-search-chips">
                ${recents.map((item) => `<button type="button" class="study-search-chip" data-quick-query="${e(item)}">${e(item)}</button>`).join("")}
              </div>
            </section>`
          : ""
      }
      <section class="study-search-section">
        <div class="study-search-section-head">
          <h2>发现 · 公版精排推荐</h2>
          <span class="study-search-hint">一键直连导入 EPUB</span>
        </div>
        <div class="study-search-discover-grid">
          ${DISCOVERY_PICKS.map(
            (pick) => `<button type="button" class="study-discover-card" data-quick-query="${e(pick.query)}">
              <span class="study-discover-tag">${e(pick.tag)}</span>
              <strong>${e(pick.title)}</strong>
              <span class="study-discover-author">${e(pick.author)}</span>
            </button>`,
          ).join("")}
        </div>
      </section>
      <section class="study-search-section">
        <div class="study-search-section-head">
          <h2>导入与书库</h2>
        </div>
        <div class="study-search-shortcuts">
          <button type="button" class="study-search-action-card" id="study-search-import-local">
            <strong>＋ 导入本地文件 / 网页链接</strong>
            <span>支持 EPUB、PDF、TXT、Markdown 与英文网页</span>
          </button>
          <a class="study-search-action-card" href="#/profile?panel=sources">
            <strong>书库连接（OPDS）</strong>
            <span>管理官方公版直连与个人 Calibre / OPDS 书库</span>
          </a>
        </div>
      </section>`;
  };

  const renderLocalResults = () => {
    const q = query.trim().toLowerCase();
    if (!q) {
      localEl.hidden = true;
      return;
    }
    const showShelf = activeScope === "all" || activeScope === "shelf";
    const showVocab = activeScope === "all" || activeScope === "vocabulary";
    const showNotes = activeScope === "all" || activeScope === "notes";
    const sections = [];

    if (showShelf) {
      const shelfHits = localCatalog.filter((item) => {
        const hay = `${item.title || ""} ${item.author || ""} ${(item.chapters || []).map((c) => c.title).join(" ")}`.toLowerCase();
        return hay.includes(q);
      });
      if (shelfHits.length || activeScope === "shelf") {
        sections.push(`<section class="study-search-section">
          <div class="study-search-section-head">
            <h2>我的书架</h2>
            <span class="study-search-hint">${shelfHits.length} 本</span>
          </div>
          ${
            shelfHits.length
              ? `<ul class="study-search-list">${shelfHits
                  .slice(0, activeScope === "shelf" ? 20 : 5)
                  .map(
                    (item) => `<li class="study-search-row">
                      <a class="study-search-row-main" href="${e(shelfItemHref(ctx, item))}">
                        <strong>${e(item.title)}</strong>
                        <span>${e(item.author || (item.is_pdf ? "PDF" : item.item_type === "book" ? "EPUB" : "文章"))}</span>
                      </a>
                      ${
                        item.item_type === "book" && item.book_id
                          ? `<button type="button" class="study-search-row-btn" data-upgrade-book="${e(item.book_id)}" data-upgrade-query="${e(`${item.title} ${item.author || ""}`.trim())}">找更优版</button>`
                          : ""
                      }
                    </li>`,
                  )
                  .join("")}</ul>`
              : `<p class="study-search-empty-copy">${localReady ? "书架中暂未找到匹配的书。" : "正在读取书架…"}</p>`
          }
        </section>`);
      }
    }

    if (showVocab) {
      const vocabHits = localVocab.filter((item) => {
        const hay = `${item.quote || ""} ${item.my_meaning || ""} ${item.dictionary_meaning || ""}`.toLowerCase();
        return hay.includes(q);
      });
      if (vocabHits.length || activeScope === "vocabulary") {
        sections.push(`<section class="study-search-section">
          <div class="study-search-section-head">
            <h2>我的词汇</h2>
            <span class="study-search-hint">${vocabHits.length} 条</span>
          </div>
          ${
            vocabHits.length
              ? `<ul class="study-search-list">${vocabHits
                  .slice(0, activeScope === "vocabulary" ? 30 : 4)
                  .map(
                    (item, idx) => `<li class="study-search-row">
                      <button type="button" class="study-search-row-main" data-jump-vocab="${idx}">
                        <strong>${e(item.quote)}</strong>
                        <span>${e(item.my_meaning || item.dictionary_meaning || "点击回到原文语境")}</span>
                      </button>
                    </li>`,
                  )
                  .join("")}</ul>`
              : `<p class="study-search-empty-copy">${localReady ? "未在生词本中找到匹配词汇。" : "正在读取词汇…"}</p>`
          }
        </section>`);
        localEl._vocabHits = vocabHits;
      }
    }

    if (showNotes) {
      const noteHits = localNotes.filter((item) => {
        const hay = `${item.title} ${item.quote} ${item.body}`.toLowerCase();
        return hay.includes(q);
      });
      if (noteHits.length || activeScope === "notes") {
        sections.push(`<section class="study-search-section">
          <div class="study-search-section-head">
            <h2>我的笔记与摘录</h2>
            <span class="study-search-hint">${noteHits.length} 条</span>
          </div>
          ${
            noteHits.length
              ? `<ul class="study-search-list">${noteHits
                  .slice(0, activeScope === "notes" ? 30 : 4)
                  .map(
                    (item, idx) => `<li class="study-search-row">
                      <button type="button" class="study-search-row-main" data-jump-note="${idx}">
                        <strong>${e(item.body || item.quote || item.title)}</strong>
                        <span>${e(item.title)}</span>
                      </button>
                    </li>`,
                  )
                  .join("")}</ul>`
              : `<p class="study-search-empty-copy">${localReady ? "未找到匹配的笔记或摘录。" : "正在读取笔记…"}</p>`
          }
        </section>`);
        localEl._noteHits = noteHits;
      }
    }

    localEl.innerHTML = sections.join("");
    localEl.hidden = sections.length === 0;
  };

  const syncView = ({ runRemote = false } = {}) => {
    const clean = query.trim();
    clearBtn.hidden = !clean;
    $$("[data-search-scope]", ctx.root).forEach((btn) => {
      const on = btn.dataset.searchScope === activeScope;
      btn.classList.toggle("is-active", on);
      btn.setAttribute("aria-selected", String(on));
    });
    if (!clean) {
      emptyEl.hidden = false;
      localEl.hidden = true;
      remoteWrap.hidden = true;
      renderEmptyState();
      return;
    }
    emptyEl.hidden = true;
    renderLocalResults();
    const showRemote = activeScope === "all" || activeScope === "discover";
    remoteWrap.hidden = !showRemote;
    if (showRemote && runRemote && clean.length >= 2) {
      saveRecent(clean);
      triggerRemoteSearch(clean);
    }
  };

  scope.on(input, "input", () => {
    query = input.value;
    syncView({ runRemote: false });
  });
  scope.on(input, "keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      query = input.value.trim();
      syncView({ runRemote: true });
    }
  });
  scope.on(submitBtn, "click", () => {
    query = input.value.trim();
    syncView({ runRemote: true });
  });
  scope.on(clearBtn, "click", () => {
    query = "";
    input.value = "";
    syncView({ runRemote: false });
    input.focus();
  });

  scope.on(ctx.root, "click", (ev) => {
    const scopeBtn = ev.target.closest("[data-search-scope]");
    if (scopeBtn) {
      activeScope = scopeBtn.dataset.searchScope;
      syncView({ runRemote: Boolean(query.trim().length >= 2 && (activeScope === "all" || activeScope === "discover")) });
      return;
    }
    const quick = ev.target.closest("[data-quick-query]");
    if (quick) {
      query = quick.dataset.quickQuery || "";
      input.value = query;
      if (activeScope !== "all" && activeScope !== "discover") activeScope = "discover";
      syncView({ runRemote: true });
      return;
    }
    if (ev.target.closest("#study-search-clear-recent")) {
      local.set(RECENT_KEY, []);
      renderEmptyState();
      return;
    }
    if (ev.target.closest("#study-search-import-local")) {
      ctx.importText();
      return;
    }
    const upgradeBtn = ev.target.closest("[data-upgrade-book]");
    if (upgradeBtn) {
      const bookId = Number(upgradeBtn.dataset.upgradeBook);
      const q = upgradeBtn.dataset.upgradeQuery || "";
      ctx.importText({ searchQuery: q, replaceBookId: Number.isFinite(bookId) ? bookId : null });
      return;
    }
    const vocabBtn = ev.target.closest("[data-jump-vocab]");
    if (vocabBtn) {
      const hit = localEl._vocabHits?.[Number(vocabBtn.dataset.jumpVocab)];
      if (hit) jumpToCollection(ctx, hit);
      return;
    }
    const noteBtn = ev.target.closest("[data-jump-note]");
    if (noteBtn) {
      const hit = localEl._noteHits?.[Number(noteBtn.dataset.jumpNote)];
      if (hit?.docId) ctx.jump(hit.docId, hit.anchor);
    }
  });

  renderEmptyState();
  syncView({ runRemote: Boolean(query.length >= 2) });
  void loadLocalData();
  if (!query) {
    requestAnimationFrame(() => {
      if (!scope.signal.aborted) input.focus({ preventScroll: true });
    });
  }
}
