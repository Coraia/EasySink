import { $, $$, e, api, busy, toast, errorBox } from "./core.js";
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

function renderResurfaceHtml(resurface, error = null, { showEmpty = false } = {}) {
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
        <span>再次遇见</span>
        <small>${resurface.interval_days > 1 ? `每 ${e(resurface.interval_days)} 天` : "每天"}重温一条收藏</small>
        <button type="button" class="text-button" data-resurface-snooze="${e(item.id)}">暂不重温</button>
        <button type="button" class="text-button" data-resurface-next>换一条</button>
        ${item.kind === "word"
          ? '<a href="#/vocabulary" class="study-muted">查看词汇</a>'
          : '<a href="#/notes" class="study-muted">查看批注</a>'}
      </div>
      <blockquote class="now-resurface-quote" data-resurface-jump="${e(item.id)}" role="button" tabindex="0" title="${e(item.quote)}">“${e(quoteText)}”</blockquote>
      <div class="now-resurface-foot">
        <button type="button" class="text-button now-resurface-jump" data-resurface-jump="${e(item.id)}">回原文 →</button>
        <span class="now-resurface-source">${source ? `— ${e(source)}` : ""}</span>
      </div>
    </section>`;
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

function renderReadingRow(item) {
  return `
    <div class="now-row" data-preview-doc="${e(item.doc_id)}" role="button" tabindex="0">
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
  } else {
    const readingNowResult = await fetchReadingNow(ctx, { limit: 5, signal: scope.signal });
    if (scope.signal.aborted) return;
    items = readingNowResult.items;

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

  let selectedItem = null;
  let previewController = null;
  scope.cleanup(() => previewController?.abort());

  const loadExcerpt = async (item, signal) => {
    if (!progressEnabled || isFallbackUnread) {
      return fetchOpeningExcerpt(item.doc_id, { signal });
    }
    return fetchProgressExcerpt(item.doc_id, { signal });
  };

  const rightHtml = `
      <div class="study-page-kicker">在读</div>
      <div class="now-list" id="now-reading-list">
        ${items.map(renderReadingRow).join("")}
      </div>
      ${items.length === 1 ? '<p class="now-single-hint">从顶栏 ＋ 放入下一本书</p>' : ""}`;

  const shell = mountStudyBook(ctx, {
    activeTab: "now",
    rightHtml,
    ariaLabel: "此刻",
  });

  const selectPreview = async (docId) => {
    const next = items.find((x) => String(x.doc_id) === String(docId));
    if (!next || next === selectedItem) return;
    const switching = selectedItem && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const hadContent = Boolean(shell.left.querySelector(".now-excerpt-surface"));
    selectedItem = next;
    previewController?.abort();
    previewController = new AbortController();
    const signal = previewController.signal;
    let loadingTimer = setTimeout(() => {
      if (signal.aborted || scope.signal.aborted) return;
      if (hadContent) {
        shell.left.setAttribute("aria-busy", "true");
      } else {
        shell.left.innerHTML = `<div class="study-page-kicker">此刻</div>
          <div class="now-meta-title">${e(next.title)}</div>
          <p class="study-muted" role="status">正在打开正文…</p>`;
      }
    }, 250);
    const clearLoadingTimer = () => {
      if (loadingTimer) {
        clearTimeout(loadingTimer);
        loadingTimer = null;
      }
      shell.left.removeAttribute("aria-busy");
    };
    signal.addEventListener("abort", clearLoadingTimer, { once: true });
    $$("[data-preview-doc]", shell.right).forEach(el => {
      const active = el.dataset.previewDoc === String(docId);
      el.classList.toggle("is-selected", active);
      el.setAttribute("aria-pressed", String(active));
      if (active && switching) {
        const lift = $(".mini-cover", el).animate([
          { transform: "none" },
          { transform: "perspective(320px) translateY(-3px) rotateY(-20deg)", filter: "drop-shadow(2px 4px 3px #0003)" },
          { transform: "none" },
        ], { duration: 280, easing: "ease-in-out" });
        signal.addEventListener("abort", () => lift.cancel(), { once: true });
      }
    });
    try {
      const excerpt = await loadExcerpt(next, signal);
      clearLoadingTimer();
      if (signal.aborted || scope.signal.aborted) return;
      shell.left.innerHTML = renderExcerptHtml(next, excerpt);
      if (switching) {
        const fade = $(".now-excerpt-body", shell.left).animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: 160, easing: "ease-out",
        });
        signal.addEventListener("abort", () => fade.cancel(), { once: true });
      }
    } catch (err) {
      clearLoadingTimer();
      if (err?.name === "AbortError" || signal.aborted || scope.signal.aborted) return;
      shell.left.innerHTML = `<div class="study-page-kicker">此刻</div>${errorBox(err)}`;
    }
  };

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
    if (jumpResurface && !ev.target.closest("button,a")) {
      ev.preventDefault();
      void jumpToCollection(ctx, jumpResurface.dataset.resurfaceJump, scope.signal).catch(err => {
        if (!scope.signal.aborted) {
          toast(err?.message || "原文暂不可定位，仍保留当前收藏快照。");
        }
      });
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
    if (!scope.signal.aborted) shell.right.insertAdjacentHTML("beforeend", renderResurfaceHtml(value, error));
  };
  await Promise.all([selectPreview(items[0].doc_id), showResurface()]);
}
