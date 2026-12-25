import {
  $,
  $$,
  e,
  api,
  Scope,
  local,
  toast,
  toastEnabled,
  setToastEnabled,
  studyTabTurnEnabled,
  setStudyTabTurnEnabled,
  devToolsEnabled,
  setDevToolsEnabled,
  syncDevTools,
  errorBox,
  date,
  openDialog,
  busy,
  storagePlace,
} from "./core.js";
import { PluginHost } from "./plugin-host.js";
import { installReadingSpaces } from "./reading-spaces.js";
import { getHostPlatform, installHostBridge, syncHostImmersive } from "./host-bridge.js";
import { aiReadingReturn, forgetAIReadingReturn } from "./ai-setup-guard.js";
import { renderStudyNow } from "./study-now.js";
import { mountSettingsBook } from "./study-book-shell.js";
import { installDiagLog } from "./diag-log.js";

installDiagLog();

// Apply persisted paper theme & word-card opacity synchronously before first route paints.
const savedTheme = local.get("theme", "");
if (savedTheme && ["paper", "sepia", "night"].includes(savedTheme)) {
  document.documentElement.dataset.theme = savedTheme;
}
const DEFAULT_WORD_CARD_OPACITY = 72;
function wordCardOpacity() {
  const raw = Number(local.get("word-card-opacity", DEFAULT_WORD_CARD_OPACITY));
  return Number.isFinite(raw) ? Math.max(50, Math.min(100, Math.round(raw))) : DEFAULT_WORD_CARD_OPACITY;
}
function applyWordCardOpacity(pct) {
  const clamped = Math.max(50, Math.min(100, Math.round(Number(pct) || DEFAULT_WORD_CARD_OPACITY)));
  document.documentElement.style.setProperty("--word-card-alpha", (clamped / 100).toFixed(2));
  const blurPx = clamped >= 98 ? 0 : Math.round(3 + ((100 - clamped) / 50) * 4);
  document.documentElement.style.setProperty("--word-card-blur", `${blurPx}px`);
  return clamped;
}
applyWordCardOpacity(wordCardOpacity());

// Lazy-load non-home views and desktop-only helpers so cold boot only parses
// the tiny Home bundle instead of the full Reader/PDF/Settings graph.
let cachedReaderCtor = null;
const loadReader = async () => {
  if (!cachedReaderCtor) {
    const mod = await import("./reader.js");
    cachedReaderCtor = mod.Reader;
  }
  return cachedReaderCtor;
};
let trackpadInstalled = false;
const ensureTrackpad = async () => {
  if (trackpadInstalled || getHostPlatform() === "android") return;
  trackpadInstalled = true;
  const { installReadingTrackpad } = await import("./reading-trackpad.js");
  installReadingTrackpad(ctx);
};
if (window.wiseReaderDesktop) {
  void import("./desktop-lifecycle.js").then((m) => m.installDesktopLifecycle());
}
const hooks = new Map(),
  routes = new Map();
const ctx = {
  root: $("#app"),
  profile: null,
  reader: null,
  scope: null,
  returnToStudyHash: "#/",
  hook(slot, fn) {
    if (!hooks.has(slot)) hooks.set(slot, new Set());
    hooks.get(slot).add(fn);
    return () => hooks.get(slot).delete(fn);
  },
  route(name, fn) {
    routes.set(name, fn);
    return () => routes.delete(name);
  },
  async run(slot, arg) {
    for (const fn of hooks.get(slot) || []) {
      if (arg?.scope?.signal.aborted) return;
      try {
        await fn(arg);
      } catch (err) {
        if (err.name === "AbortError") return;
        console.warn("Optional feature failed", err);
        toast("一项辅助功能暂时不可用，正文仍可阅读", { error: true });
      }
    }
  },
  enabled: (id) => host.enabled(id),
  navigate(hash) {
    if (location.hash === hash) route();
    else location.hash = hash;
  },
  refresh: () => route(),
  cards,
  importText: (initial) => importText(initial),
  openDialog,
  jump(doc_id, anchor) {
    if (anchor) local.set(`jump:${doc_id}`, anchor);
    ctx.navigate(`#/read/${doc_id}`);
  },
  commitReadingRange(previous, pages) {
    if (ctx.reader !== previous || previous.scope.signal.aborted || !pages) return;
    // Everything required to draw the destination was prepared before landing.
    // Replace only after commit; never enter route()'s loading screen.
    const painter = previous.pages.painter;
    const origin = previous.pages.departure();
    previous.rangeHandoff = true;
    painter.handingOff = true;
    previous.scope.dispose();
    const scope = (ctx.scope = new Scope());
    ctx.readStarted = performance.now();
    const ReaderCtor = cachedReaderCtor;
    if (!ReaderCtor) return;
    const reader = new ReaderCtor(ctx, scope, pages.r.doc, {pages, painter, origin});
    // This committed page turn supersedes an older interrupted jump. Handoff
    // skips normal jump restoration, so leaving it queued would move a later reopen.
    local.remove(`jump:${reader.doc.id}`);
    local.remove(`search-highlight:${reader.doc.id}`);
    ctx.reader = reader;
    history.pushState(null, "", `#/read/${reader.doc.id}`);
    const trackpad = previous.pages.trackpad;
    reader.mount().then(() => {
      // Reader.mount() creates the destination ReadingPages. Moving an active
      // native-input owner before that point leaves queued gestures pointing
      // at undefined instead of the new chapter.
      if (!scope.signal.aborted) trackpad?.handoff?.(reader);
    }).catch(error => {
      if (error.name !== "AbortError" && !scope.signal.aborted)
        reader.status("阅读工具暂未完成加载，正文已保留。请稍后重新打开。", {error: true});
    });
    const root = $(".reader");
    if (root) root.dataset.rangeTurns = JSON.stringify(ctx.rangeTurns || []);
  },
};
const host = new PluginHost(ctx);
ctx.host = host;
installReadingSpaces(ctx);
installHostBridge(ctx);
const palette = [
  "#dce4d8",
  "#e9dfcc",
  "#dce5e7",
  "#e7dcd1",
  "#dfe0eb",
  "#e5e8d0",
];
function cards(items) {
  return items
    .map((d, i) => {
      if (d.cardKey) return `<article class="book-card" data-card-key="${e(d.cardKey)}"><div class="book-cover" style="--cover:${palette[i % palette.length]}"><small>${e(d.coverLabel)}</small><div class="cover-title">${e(d.title)}</div></div><div class="book-info"><h3>${e(d.title)}</h3><div class="row"><span data-card-subtitle>${e(d.subtitle)}</span><span>·</span><span>${date(d.created_at)}</span></div><div data-card-status>${d.statusHTML || ""}</div><footer><a class="book-card-open" data-card-open href="${e(d.href)}" aria-label="${e(d.title)} · 打开"><span data-card-action>${e(d.action)}</span><span aria-hidden="true"> ↗</span></a><a class="book-card-status-link" href="${e(d.statusHref)}">处理详情</a></footer></div></article>`;
      return `<a class="book-card" href="${d.href || "#/read/" + d.id}"><div class="book-cover" style="--cover:${palette[i % palette.length]}"><small>${e(d.coverLabel || "EASYSINK / ARTICLE")}</small><div class="cover-title">${e(d.title)}</div></div><div class="book-info"><h3>${e(d.title)}</h3><div class="row"><span>${e(d.subtitle || `${d.word_count?.toLocaleString() || 0} 词`)}</span><span>·</span><span>${date(d.created_at)}</span></div>${d.readingChapter ? `<p class="meta">${e(d.readingChapter)}</p>` : ""}<footer><span>${e(d.action || "打开阅读")}</span><span>↗</span></footer></div></a>`;
    })
    .join("");
}
const SPREAD_ROUTES = new Set([
  "", "history", "library", "notes", "bookmarks", "collections", "vocabulary",
  "records", "stats", "profile", "settings", "ai", "labs", "pdf-recycle", "evidence",
]);
let metaFetchedAt = 0;
let idleWarmScheduled = false;

// Book sources fetched ahead of use: Home warms its top books, an open chapter
// warms its neighbours. The article and the reader's own records are separate
// parts, so a record change never forces the article to be fetched again.
const READING_PREFETCH_TTL_MS = 60_000;
const READING_PREFETCH_MAX = 4;
const readingPrefetchCache = new Map();

const superseded = () => new DOMException("Prefetched source superseded", "AbortError");
function dropReadingPart(entry, name) {
  const part = entry.parts.get(name);
  entry.parts.delete(name);
  part?.controller.abort(superseded());
}
function dropReadingEntry(entry) {
  readingPrefetchCache.delete(entry.key);
  for (const name of [...entry.parts.keys()]) dropReadingPart(entry, name);
}
function invalidateReadingPrefetch(docId = null, { stateOnly = false } = {}) {
  for (const entry of [...readingPrefetchCache.values()]) {
    if (docId != null && entry.id !== Number(docId)) continue;
    // Home's bundle carries its records with the article.
    if (stateOnly && !entry.bundle) dropReadingPart(entry, "state");
    else dropReadingEntry(entry);
  }
}

function readingEntry(id, density = null) {
  const key = `${id}:${density ?? ""}`;
  const existing = readingPrefetchCache.get(key);
  if (existing && Date.now() - existing.ts < READING_PREFETCH_TTL_MS) return existing;
  readingPrefetchCache.delete(key);
  // An evicted entry may still be feeding a page that is being prepared, so
  // eviction only forgets it. Invalidation is what cancels the request.
  while (readingPrefetchCache.size >= READING_PREFETCH_MAX)
    readingPrefetchCache.delete(readingPrefetchCache.keys().next().value);
  const entry = { key, id, density, ts: Date.now(), parts: new Map() };
  readingPrefetchCache.set(key, entry);
  return entry;
}
// A failed part is forgotten at once, so the next caller asks again.
function readingPart(entry, name, path) {
  const existing = entry.parts.get(name);
  if (existing) return existing.promise;
  const part = { controller: new AbortController(), promise: null };
  part.promise = api(path, { signal: part.controller.signal }).catch((error) => {
    if (entry.parts.get(name) === part) entry.parts.delete(name);
    throw part.controller.signal.aborted ? part.controller.signal.reason : error;
  });
  part.promise.catch(() => {});
  entry.parts.set(name, part);
  return part.promise;
}

function prefetchReadingDoc(docId) {
  const id = Number(docId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const entry = readingEntry(id);
  entry.bundle ??= Promise.all([
    readingPart(entry, "doc", `/documents/${id}?compact=true`),
    readingPart(entry, "progress", `/documents/${id}/progress`).catch(() => null),
    readingPart(entry, "state", `/collections/state/${id}`).catch(() => null),
  ]).then(
    ([doc, progress, collectionsState]) => ({ doc, progress, collectionsState }),
    () => {
      if (readingPrefetchCache.get(entry.key) === entry) dropReadingEntry(entry);
      return null;
    },
  );
  return entry.bundle;
}

function consumeReadingPrefetch(docId) {
  const entry = readingPrefetchCache.get(`${Number(docId)}:`);
  if (!entry?.bundle) return null;
  // Consume once so returning to Home and reopening picks up freshly saved progress.
  readingPrefetchCache.delete(entry.key);
  return Date.now() - entry.ts < READING_PREFETCH_TTL_MS ? entry.bundle : null;
}

// Each part is requested on first use and shared by later callers.
ctx.readingSource = (docId, density) => {
  const id = Number(docId), entry = readingEntry(id, density);
  const article = () => readingPart(entry, "doc", `/documents/${id}?compact=true&density=${density}`);
  const records = () => host.enabled("collections")
    ? readingPart(entry, "state", `/collections/state/${id}`) : null;
  return { article, records, fetch() { article(); records(); } };
};
ctx.prefetchReadingDoc = prefetchReadingDoc;
ctx.invalidateReadingPrefetch = invalidateReadingPrefetch;
function scheduleIdlePrewarm() {
  if (idleWarmScheduled) return;
  idleWarmScheduled = true;
  const run = () => {
    void loadReader().catch(() => {});
    void import("./study-catalog.js").catch(() => {});
    void import("./study-vocabulary.js").catch(() => {});
    void import("./study-notes.js").catch(() => {});
    void import("./study-search.js").catch(() => {});
    void import("./ai-settings.js").catch(() => {});
    // Low-priority background book-source preflight after first paint settles,
    // so opening search later is already warm & ready with zero startup cost.
    setTimeout(() => {
      void api("/sources/health").catch(() => {});
    }, 1600);
  };
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(run, { timeout: 700 });
  } else {
    setTimeout(run, 350);
  }
}

async function route({ initialBoot = false } = {}) {
  const keptReader = Boolean($(".paged-reader", ctx.root));
  const keptBook = Boolean($(".study-book", ctx.root));
  const keptView = keptReader
    ? $(".paged-reader", ctx.root)
    : keptBook
      ? $(".study-book", ctx.root)
      : null;
  ctx.readStarted = performance.now();
  ctx.scope?.dispose();
  ctx.reader = null;
  const scope = (ctx.scope = new Scope());
  const hash = location.hash.replace(/^#\/?/, "");
  const [rawPath, rawQuery = ""] = hash.split("?");
  const [requestedName, id] = rawPath.split("/");
  const query = new URLSearchParams(rawQuery);
  const name = requestedName === "picturebook" ? "read" : requestedName;
  const reading = name === "read" && /^\d+$/.test(id);
  const routeId = name || "now";
  const aiReturn = aiReadingReturn();
  const configuring = name === "ai" && Boolean(aiReturn);
  if (aiReturn && !configuring && !(name === "read" && Number(id) === aiReturn.doc_id))
    forgetAIReadingReturn();
  if (name !== "read" && !configuring) {
    // Remember the exact non-reader route so leaving a book returns to where
    // the user actually came from (此刻 / 书架 / 词汇 / 笔记 / 搜索).
    ctx.returnToStudyHash = hash ? `#/${hash}` : "#/";
  }
  document.body.dataset.studyRoute = routeId;
  syncTopSearchForRoute(routeId);
  if (keptReader) {
    // Keep reading classes until the next view is ready to paint (prevents
    // full-screen --paper -> --bg background flash on chapter jumps & returns).
    document.body.classList.add("reading", "paged-reading");
    document.body.classList.remove("immersive", "picturebook-reading", "children-space");
  } else if (keptBook) {
    // Keep study shell intact while loading the next spread or opening a book.
    document.body.classList.remove("reading", "immersive", "paged-reading", "picturebook-reading", "children-space");
  } else {
    document.body.classList.remove("reading", "immersive", "paged-reading", "picturebook-reading", "children-space");
    if (reading) document.body.classList.add("paged-reading");
  }
  if (reading) syncHostImmersive(true);
  else if (!keptReader) syncHostImmersive(false);
  const headerContext = $("#header-context");
  if (headerContext) headerContext.textContent = "你的英文阅读空间";
  $$("[data-nav]").forEach((a) =>
    a.classList.toggle("active", a.dataset.nav === (name || "home")),
  );
  // Keep the rendered book or reader page on screen while the next route loads
  // so jumping between chapters or returning to a previous page never flashes
  // a blank --bg loading screen.
  const hasBootSkeleton = initialBoot && Boolean($(".app-boot-skeleton", ctx.root));
  if (keptView) keptView.setAttribute("aria-busy", "true");
  else if (!hasBootSkeleton) ctx.root.innerHTML = '<div class="loading" role="status">正在打开…</div>';
  if (!keptView) window.scrollTo(0, 0);
  let pendingPluginSync = null;
  try {
    const isHome = !name || name === "history";
    const needsFreshMeta =
      initialBoot ||
      !ctx.profile ||
      !host.catalog.length ||
      (!isHome && host.active.size === 0) ||
      name === "labs" ||
      name === "profile" ||
      name === "settings" ||
      Date.now() - metaFetchedAt > 15_000;
    const preparation = { docId: reading ? Number(id) : null, scope };
    const prefetchedReadingPromise = reading ? consumeReadingPrefetch(id) : null;
    if (reading) {
      await host.ready();
      if (!prefetchedReadingPromise) {
        await ctx.run("prepare-document", preparation);
      }
    }
    // Reuse fresh in-memory plugins & profile across quick in-app tab switches so
    // tapping tabs or opening a book skips redundant /plugins + /profile RTTs.
    // For reading routes, consume Home's idle prefetch cache when warm (0ms wait)
    // or fetch document + saved progress in parallel.
    const readingBundlePromise = reading
      ? (async () => {
          if (prefetchedReadingPromise) {
            const hit = await prefetchedReadingPromise;
            if (hit?.doc) return hit;
          }
          const [doc, progress] = await Promise.all([
            api(`/documents/${id}?compact=true`, { signal: scope.signal }),
            api(`/documents/${id}/progress`, { signal: scope.signal }).catch(() => null),
          ]);
          return { doc, progress, collectionsState: null };
        })()
      : Promise.resolve(null);
    const [pluginsRes, profile, readingBundle, ReaderCtor] = await Promise.all([
      needsFreshMeta
        ? api("/plugins", { signal: scope.signal })
        : Promise.resolve({ plugins: host.catalog }),
      needsFreshMeta
        ? api("/profile", { signal: scope.signal })
        : Promise.resolve(ctx.profile),
      readingBundlePromise,
      reading ? loadReader() : null,
    ]);
    const doc = readingBundle?.doc || null;
    const initialProgress = readingBundle?.progress || null;
    if (reading && readingBundle?.collectionsState) {
      preparation.prefetchedCollectionsState = readingBundle.collectionsState;
    } else if (reading && prefetchedReadingPromise) {
      await ctx.run("prepare-document", preparation);
    }
    if (scope.signal.aborted) return;
    let deferredHomePluginCatalog = null;
    if (needsFreshMeta) {
      metaFetchedAt = Date.now();
      host.applyCatalog(pluginsRes.plugins);
      if (isHome && initialBoot) {
        // Defer loading 12+ plugin modules until right after Home paints so
        // first paint gets 100% of loopback connections & main-thread CPU.
        deferredHomePluginCatalog = pluginsRes.plugins;
      } else {
        pendingPluginSync = host.sync(pluginsRes.plugins);
      }
    } else {
      pendingPluginSync = host.ready();
      // Stale-while-revalidate: keep tab switches instant while still picking up
      // external plugin toggles without waiting for the 15s TTL.
      const prevState = JSON.stringify((host.catalog || []).map((p) => [p.id, Boolean(p.enabled)]));
      void api("/plugins", { signal: scope.signal })
        .then(async (fresh) => {
          if (scope.signal.aborted || !fresh?.plugins) return;
          metaFetchedAt = Date.now();
          const nextState = JSON.stringify(fresh.plugins.map((p) => [p.id, Boolean(p.enabled)]));
          if (nextState !== prevState) {
            host.applyCatalog(fresh.plugins);
            await host.sync(fresh.plugins);
            if (!scope.signal.aborted) void route();
          }
        })
        .catch(() => {});
    }
    if (!isHome && pendingPluginSync) {
      await pendingPluginSync;
      if (scope.signal.aborted) return;
    }
    ctx.profile = profile;
    if (!reading && keptReader) {
      document.body.classList.remove("reading", "immersive", "paged-reading");
      syncHostImmersive(false);
    }
    if (!reading) window.scrollTo(0, 0);
    if (reading) {
      if (doc.reading_space === "children")
        ctx.navigate(doc.children_book_id ? `#/living-book/${doc.id}` : "#/children");
      else {
        await ensureTrackpad();
        if (scope.signal.aborted) return;
        ctx.reader = new ReaderCtor(ctx, scope, doc);
        ctx.reader.preparation = preparation;
        if (preparation.prefetchedCollectionsState && !ctx.reader.collectionsSeed) {
          ctx.reader.collectionsSeed = preparation.prefetchedCollectionsState;
        }
        ctx.reader.initialProgress = initialProgress;
        await ctx.reader.mount();
      }
    } else if (isHome) {
      await renderStudyNow(ctx, scope);
      if (deferredHomePluginCatalog) {
        requestAnimationFrame(() => {
          void host.sync(deferredHomePluginCatalog);
        });
      }
      if (!scope.signal.aborted) {
        void import("./reader-guides.js").then(({ migrateLegacyOnboarding }) => {
          if (!scope.signal.aborted) void migrateLegacyOnboarding(ctx);
        });
      }
    } else if (name === "library") {
      const { renderStudyCatalog } = await import("./study-catalog.js");
      if (!scope.signal.aborted) await renderStudyCatalog(ctx, scope);
    } else if (name === "notes") {
      const { renderStudyNotes } = await import("./study-notes.js");
      if (!scope.signal.aborted) await renderStudyNotes(ctx, scope);
    } else if (name === "bookmarks") {
      const { renderStudyNotes } = await import("./study-notes.js");
      if (!scope.signal.aborted) await renderStudyNotes(ctx, scope, { initialFilter: "bookmark" });
    } else if (name === "collections") {
      if (query.get("kind") === "word") {
        const { renderStudyVocabulary } = await import("./study-vocabulary.js");
        if (!scope.signal.aborted) await renderStudyVocabulary(ctx, scope);
      } else {
        const { renderStudyNotes } = await import("./study-notes.js");
        if (!scope.signal.aborted) await renderStudyNotes(ctx, scope, { initialFilter: "excerpt" });
      }
    } else if (name === "vocabulary") {
      const { renderStudyVocabulary } = await import("./study-vocabulary.js");
      if (!scope.signal.aborted) await renderStudyVocabulary(ctx, scope);
    } else if (name === "records" || name === "stats") {
      const { renderStudyRecords } = await import("./study-records.js");
      if (!scope.signal.aborted) await renderStudyRecords(ctx, scope);
    } else if (name === "search") {
      const { renderStudySearch } = await import("./study-search.js");
      if (!scope.signal.aborted) {
        await renderStudySearch(ctx, scope, {
          initialQuery: query.get("q") || "",
          from: query.get("from") || "now",
          replaceBookId: query.get("replace") ? Number(query.get("replace")) : null,
        });
      }
    } else if (name === "profile" || name === "settings") {
      const shell = mountSettingsBook(ctx, "profile");
      await renderProfile(scope, shell.body, { openSources: query.get("panel") === "sources" });
    } else if (name === "ai") {
      const [{ renderAI }] = await Promise.all([import("./ai-settings.js")]);
      if (!scope.signal.aborted) {
        const shell = mountSettingsBook(ctx, "ai");
        await renderAI({ ...ctx, root: shell.body }, scope);
      }
    } else if (name === "labs") {
      const shell = mountSettingsBook(ctx, "labs");
      await renderLabs(scope, shell.body);
    } else if ((name === "pdf-recycle" || name === "evidence") && routes.has(name)) {
      const shell = mountSettingsBook(ctx, name);
      const prevRoot = ctx.root;
      ctx.root = shell.body;
      try {
        await routes.get(name)(scope, id);
      } finally {
        ctx.root = prevRoot;
      }
    } else if (name === "jobs") {
      await renderJobs(scope);
    } else if (routes.has(name)) {
      await routes.get(name)(scope, id);
    } else {
      ctx.root.innerHTML =
        '<div class="empty"><h2>这个功能已关闭</h2><p>可在功能管理里重新开启，原来的数据仍在。</p><a class="button" href="#/labs">打开功能管理</a></div>';
    }
  } catch (err) {
    if (err.name === "AbortError" || scope.signal.aborted) return;
    document.body.classList.remove("reading", "immersive", "paged-reading");
    if (err.status === 401) {
      if (pendingPluginSync) await pendingPluginSync.catch(() => {});
      else {
        try {
          const { plugins } = await api("/plugins", { signal: scope.signal });
          await host.sync(plugins);
        } catch {}
      }
      if (routes.has("login")) {
        await routes.get("login")(scope);
        return;
      }
    }
    scope.dispose();
    ctx.reader = null;
    ctx.root.innerHTML = `<div class="page"><h1>暂时无法打开</h1>${errorBox(err)}<button id="retry-page">重新连接</button></div>`;
    $("#retry-page").onclick = () => route();
  }
}
function importText(initial = null) {
  const saved = local.get("import-draft", { title: "", text: "" });
  const draft = initial
    ? { title: initial.title ?? saved.title ?? "", text: initial.text ?? saved.text ?? "" }
    : saved;
  const d = openDialog(
    "把内容放进来",
    `<form id="paste-form" class="stack unified-import"><div id="book-source-search-slot"></div><div class="import-or-divider" id="import-or-divider" hidden><span>或导入本地文件 · 网页链接 · 粘贴英文</span></div><div id="import-entry" class="import-entry"><textarea id="paste-text" rows="${getHostPlatform() === "android" ? 4 : 7}" required aria-label="粘贴网页链接或文字" placeholder="${getHostPlatform() === "android" ? "粘贴网页链接或文字，或点下方选择文件" : "粘贴网页链接或文字，也可以把文件拖到这里"}">${e(draft.text)}</textarea><div class="import-entry-footer"><span id="import-supported">粘贴英文文字</span><span id="import-file-slot"></span></div></div><div id="import-detected" class="import-detected" role="status" aria-live="polite"><strong id="import-detected-title">等待内容</strong><span id="import-detected-copy">系统会自动识别链接、文字或文件；只有需要选择时才会继续询问。</span></div><div id="import-extension"></div><div id="import-text-options" hidden><label for="paste-title">标题（可选）</label><input id="paste-title" placeholder="给这篇阅读起个名字" value="${e(draft.title)}"></div><div class="import-actions"><button id="import-clear" type="button">清除</button><span class="save-state" id="paste-state">草稿保留在${storagePlace()}</span><button id="import-continue" class="primary" type="submit" disabled>继续</button></div></form>`,
  );
  d.classList.add("import-dialog");
  if (initial?.searchQuery) d.dataset.searchQuery = String(initial.searchQuery);
  else delete d.dataset.searchQuery;
  if (initial?.replaceBookId) d.dataset.replaceBookId = String(initial.replaceBookId);
  else delete d.dataset.replaceBookId;
  $(".dialog-head h2", d).innerHTML = '<span class="import-kicker">添加阅读</span>把内容放进来';
  d.addEventListener("close", () => {
    d.classList.remove("import-dialog");
    delete d.dataset.searchQuery;
    delete d.dataset.replaceBookId;
  }, { once: true });
  const form = $("#paste-form", d);
  const text = $("#paste-text", d);
  const title = $("#paste-title", d);
  const textOptions = $("#import-text-options", d);
  const detectedTitle = $("#import-detected-title", d);
  const detectedCopy = $("#import-detected-copy", d);
  const submit = $("#import-continue", d);
  const pasteState = $("#paste-state", d);
  const renderText = () => {
    if (!form.dataset.importKind || form.dataset.importKind === "text") {
      const value = text.value.trim();
      form.dataset.importKind = value ? "text" : "";
      textOptions.hidden = !value;
      detectedTitle.textContent = value ? "已识别为粘贴文字" : "等待内容";
      detectedCopy.textContent = value
        ? `约 ${value.split(/\s+/).filter(Boolean).length} 个英文单词；不会联网。`
        : "系统会自动识别链接、文字或文件；只有需要选择时才会继续询问。";
      submit.disabled = !value;
      submit.textContent = value ? "开始阅读 →" : "继续";
    }
  };
  form.oninput = () => {
    const value = text.value.trim();
    if (/^https?:\/\/\S+$/i.test(value)) {
      const savedDraft = local.get("import-draft", null);
      if (savedDraft?.text === text.value) local.remove("import-draft");
      pasteState.textContent = "网页链接不会保存为文字草稿";
      return;
    }
    if (!form.dataset.importKind || form.dataset.importKind === "text") renderText();
    if (form.dataset.importKind && form.dataset.importKind !== "text") return;
    const saved = local.set("import-draft", {
      title: title.value,
      text: text.value,
    });
    pasteState.textContent = saved
      ? "草稿已自动保存"
      : "草稿未保存，请复制内容";
  };
  $("#import-clear", d).onclick = () => {
    text.value = "";
    title.value = "";
    form.dataset.importKind = "";
    local.remove("import-draft");
    pasteState.textContent = `草稿保留在${storagePlace()}`;
    form.dispatchEvent(new CustomEvent("wr:import-clear", { bubbles: true }));
    renderText();
    text.focus();
  };
  form.onsubmit = (ev) => {
    ev.preventDefault();
    if (form.dataset.importKind !== "text") return;
    busy(
      submit,
      async () => {
        const source = text.value.trim();
        if (!source) throw new Error("先粘贴一些英文内容");
        const doc = await api("/documents", {
          method: "POST",
          body: { title: title.value, text: source },
        });
        local.remove("import-draft");
        d.close();
        ctx.navigate("#/read/" + doc.id);
      },
      "正在整理…",
    ).catch(() => {});
  };
  renderText();
  host.ready()
    .then(() => ctx.run("importDialog", d))
    .then(() => {
      if (initial?.text) {
        text.dispatchEvent(new Event("input", { bubbles: true }));
      }
    })
    .catch((err) => toast(err.message, { error: true }));
}
async function renderProfile(scope, container = ctx.root, { openSources = false } = {}) {
  const p = ctx.profile;
  const focusDomains = new Set(p.focus_domains || []);
  let queue = Promise.resolve();
  let latest = 0;
  let pending = {};
  const domainSummary = (count) => count ? `已选择 ${count} 个领域` : "未选择 · 使用默认辅助";
  const currentTheme = document.documentElement.dataset.theme || local.get("theme", "paper") || "paper";
  const canPinShortcut = Boolean(window.easySinkHost && typeof window.easySinkHost.pinChildrenShortcut === "function");
  const openSourcesInitially = Boolean(openSources);
  container.innerHTML = `<div class="settings-layout"><section class="card my-hub-card" aria-label="我的书房">
    <div class="my-theme-row" role="group" aria-label="阅读纸色">
      <span class="my-theme-label">阅读纸色</span>
      <div class="my-theme-pills">
        ${[
          ["paper", "纸白"],
          ["sepia", "暖米"],
          ["night", "夜间"],
        ]
          .map(
            ([id, label]) =>
              `<button type="button" class="my-theme-pill${currentTheme === id ? " is-active" : ""}" data-profile-theme="${id}" aria-pressed="${currentTheme === id}">${label}</button>`,
          )
          .join("")}
      </div>
    </div>
    <div class="my-quick-grid">
      <a class="my-quick-tile" href="#/records">
        <strong>阅读记录</strong>
        <span>时长、读完书单与进度</span>
      </a>
      <button type="button" class="my-quick-tile" id="my-open-sources" aria-expanded="${openSourcesInitially}">
        <strong>书源与书库</strong>
        <span>公版直连与个人书库</span>
      </button>
      <button type="button" class="my-quick-tile" id="my-open-onboarding">
        <strong>新手指引与手势</strong>
        <span>翻页、菜单、上滑词注与查词</span>
      </button>
      <button type="button" class="my-quick-tile" id="my-export-diag-log">
        <strong>反馈与导出日志</strong>
        <span>分享或复制诊断日志定位问题</span>
      </button>
    </div>
    <div class="my-children-row">
      <a class="my-children-link" href="#/children" data-switch-children>
        <span>
          <strong>绘本空间</strong>
          <small>给孩子的独立书房，退出需长按确认</small>
        </span>
        <span class="my-chevron" aria-hidden="true">›</span>
      </a>
      ${canPinShortcut ? '<button type="button" class="text-button my-pin-btn" id="pin-children-shortcut">添加到桌面</button>' : ""}
    </div>
    <div id="my-sources-panel" class="my-sources-panel"${openSourcesInitially ? "" : " hidden"}></div>
  </section><div class="page-head my-desktop-only-head"><div><div class="eyebrow">MAKE IT YOURS</div><h1>刚刚好的帮助。</h1><p>所有选择都会自动保存。读得越多，越懂你的需要。</p></div><span class="save-state" id="profile-save" role="status">已同步</span></div><section class="card"><div class="row between"><h2>阅读辅助</h2><span class="save-state my-mobile-save-state" id="profile-save-mobile" role="status"></span></div><div class="setting-row"><div><strong>从熟悉的程度开始</strong><p>决定哪些词会自动加注释，可以随时调整，不需要先做测试。</p></div><select id="vocab-level" aria-label="英语熟悉程度">${[
    [3500, "基础阅读"],
    [4500, "大学四级左右"],
    [6000, "大学六级左右"],
    [8000, "熟练阅读"],
    [12000, "进阶阅读"],
  ]
    .map(
      ([v, label]) =>
        `<option value="${v}" ${p.vocab_size === v ? "selected" : ""}>${label}</option>`,
    )
    .join(
      "",
    )}${![3500, 4500, 6000, 8000, 12000].includes(p.vocab_size) ? `<option selected value="${p.vocab_size}">自定义 · ${p.vocab_size}</option>` : ""}</select></div><div class="setting-row"><div><strong>辅助密度</strong><p>每百词约显示多少处解释。要求保留的注释优先显示。</p></div><select id="default-density" aria-label="辅助密度">${[
    [0, "原文"],
    [2, "轻 · 2 处"],
    [4, "适中 · 4 处"],
    [8, "多 · 8 处"],
  ]
    .map(
      ([v, label]) =>
        `<option value="${v}" ${p.density === v ? "selected" : ""}>${label}</option>`,
    )
    .join(
      "",
    )}${![0, 2, 4, 8].includes(p.density) ? `<option selected value="${p.density}">${p.density} 处</option>` : ""}</select></div><div class="setting-row setting-row-range"><div><strong>词卡背景透明度</strong><p>调节阅读时词卡的通透程度，方便看清背后正文与词注动画。</p></div><div class="setting-range-wrap"><div class="setting-range-meta"><span>通透</span><strong id="word-card-opacity-val">${wordCardOpacity()}%</strong><span>实色</span></div><input type="range" id="word-card-opacity" min="50" max="100" step="2" value="${wordCardOpacity()}" aria-label="词卡背景透明度"></div></div><div class="setting-row"><div><strong>重复解释</strong><p>同一个词在一篇文章中再次出现时，仍显示解释。</p></div><input class="switch" type="checkbox" id="repeat" aria-label="重复解释" ${p.repeat ? "checked" : ""}></div><div class="setting-row"><div><strong>表达与文化注释</strong><p>${p.l1_available ? "已连接 AI，在阅读时主动请求上下文解释与语法分析。" : "常用表达可离线解释；上下文解释与语法分析需配置 AI 后主动请求。"}</p></div><input class="switch" type="checkbox" id="l1-enabled" aria-label="表达与文化注释" ${p.l1_enabled ? "checked" : ""}></div><div class="setting-row"><div><strong>显示底部操作提示</strong><p>操作后在底部短暂显示撤销与确认提示；错误提示始终显示。</p></div><input class="switch" type="checkbox" id="toast-enabled" data-toast-toggle aria-label="显示底部操作提示" ${toastEnabled() ? "checked" : ""}></div><div class="setting-row"><div><strong>阅读新手指引</strong><p>在阅读页面中按场景轻提示翻页、菜单、上滑消散词注与长按选字；关闭后不再弹出，重新打开可从头体验。</p></div><input class="switch" type="checkbox" id="reader-guides-enabled" data-reader-guides-toggle aria-label="阅读新手指引" ${!p.guides_v2_completed ? "checked" : ""}></div><div class="setting-row"><div><strong>切换栏目翻页动效</strong><p>切换底部或侧边书房栏目时播放纸页翻动动画；关闭则立即直切。</p></div><input class="switch" type="checkbox" id="study-tab-turn-enabled" data-tab-turn-toggle aria-label="切换栏目翻页动效" ${studyTabTurnEnabled() ? "checked" : ""}></div></section><section class="card"><div class="row between"><h2>需要加强的领域</h2><button class="text-button" id="clear-focus-domains" ${focusDomains.size ? "" : "disabled"}>清空选择</button></div><p class="muted">选择你希望加强理解的领域，在当前辅助密度内优先显示相关解释。未选择时使用默认辅助；取消或清空即可恢复。</p><div class="chips" id="domains">${Object.entries(
    p.domain_catalog,
  )
    .map(
      ([id, label]) =>
        `<button class="chip" data-domain="${id}" aria-pressed="${focusDomains.has(id)}">${e(label)}</button>`,
    )
    .join(
      "",
    )}</div><p class="save-state" id="domain-state" role="status">${domainSummary(focusDomains.size)} · 已保存</p></section><section class="card"><div class="row between"><div><h2>了解我的阅读起点</h2><p class="muted" style="margin:0;font-size:14px">可选的短测试，给出词频熟悉度范围。</p></div><button id="vocab-test">试一试 →</button></div><div id="vocab-test-area"></div></section><section class="card row between"><div><h3>AI 与语音</h3><p class="muted">配置按需解释、选区翻译、语法分析和朗读。</p></div><a class="button" href="#/ai">配置服务 →</a></section><div id="profile-extensions" class="stack"></div><section class="card"><h2>高级与开发诊断</h2><div class="setting-row"><div><strong>开发者与诊断工具</strong><p>在侧边栏和阅读器「更多」菜单中显示功能管理、PDF 处理、正文分类、标注反馈趋势与本机阅读证据。</p></div><input class="switch" type="checkbox" id="dev-tools-enabled" aria-label="开发者与诊断工具" ${devToolsEnabled() ? "checked" : ""}></div><div class="row wrap" id="dev-tools-links" ${devToolsEnabled() ? "" : "hidden"} style="margin-top:12px"><a class="button" href="#/labs">功能管理 →</a><a class="button" href="#/evidence">本机阅读证据 →</a></div></section></div>`;
  const setProfileSaveText = (text) => {
    const a = $("#profile-save");
    const b = $("#profile-save-mobile");
    if (a) a.textContent = text;
    if (b) b.textContent = text;
  };
  const save = (fields) => {
    pending = { ...pending, ...fields };
    const snapshot = { ...pending };
    const version = ++latest;
    setProfileSaveText("保存中…");
    queue = queue
      .catch(() => {})
      .then(() => api("/profile", { method: "PATCH", body: snapshot }))
      .then((saved) => {
        ctx.profile = saved;
        invalidateReadingPrefetch();
        if (version === latest) pending = {};
        if (!scope.signal.aborted && version === latest) {
          setProfileSaveText("已自动保存 ✓");
          $("#domain-state").textContent =
            `${domainSummary(saved.focus_domains.length)} · 已保存`;
        }
      })
      .catch((err) => {
        if (!scope.signal.aborted && version === latest) {
          $("#domain-state").textContent = `${domainSummary(focusDomains.size)} · 保存失败，等待重试`;
          const retryHtml = '<button class="text-button" id="retry-save">保存失败 · 重试</button>';
          if ($("#profile-save")) $("#profile-save").innerHTML = retryHtml;
          if ($("#profile-save-mobile")) $("#profile-save-mobile").textContent = "保存失败";
          const retryBtn = $("#retry-save");
          if (retryBtn) retryBtn.onclick = () => save({});
        }
        toast(err.message, { error: true });
      });
  };
  scope.on($("#vocab-level"), "change", (ev) =>
    save({ vocab_size: +ev.target.value }),
  );
  scope.on($("#default-density"), "change", (ev) =>
    save({ density: +ev.target.value }),
  );
  scope.on($("#repeat"), "change", (ev) => save({ repeat: ev.target.checked }));
  scope.on($("#l1-enabled"), "change", (ev) =>
    save({ l1_enabled: ev.target.checked }),
  );
  const toastToggle = $("#toast-enabled");
  scope.on(toastToggle, "change", (ev) => {
    setToastEnabled(ev.target.checked);
    setProfileSaveText("已自动保存 ✓");
  });
  scope.on(window, "wr:toast-pref-change", () => {
    toastToggle.checked = toastEnabled();
  });
  const guidesToggle = $("#reader-guides-enabled");
  if (guidesToggle) {
    scope.on(guidesToggle, "change", (ev) => {
      const enabled = ev.target.checked;
      if (enabled) {
        void import("./reader-guides.js").then(({ resetSessionGuidesSeen }) => resetSessionGuidesSeen());
        save({ guides_v2_completed: false, onboarding_completed: false, guides_seen: [] });
        toast("已开启新手指引，进入阅读页即可体验");
      } else {
        save({ guides_v2_completed: true, onboarding_completed: true });
        toast("已关闭新手指引，可随时在此重新开启");
      }
    });
  }
  const tabTurnToggle = $("#study-tab-turn-enabled");
  scope.on(tabTurnToggle, "change", (ev) => {
    setStudyTabTurnEnabled(ev.target.checked);
    setProfileSaveText("已自动保存 ✓");
  });
  const cardOpacityInput = $("#word-card-opacity");
  const cardOpacityVal = $("#word-card-opacity-val");
  if (cardOpacityInput) {
    const syncCardOpacity = () => {
      const val = applyWordCardOpacity(cardOpacityInput.value);
      if (cardOpacityVal) cardOpacityVal.textContent = `${val}%`;
      local.set("word-card-opacity", val);
      setProfileSaveText("已自动保存 ✓");
    };
    scope.on(cardOpacityInput, "input", syncCardOpacity);
    scope.on(cardOpacityInput, "change", syncCardOpacity);
  }
  scope.on(window, "wr:tab-turn-pref-change", () => {
    tabTurnToggle.checked = studyTabTurnEnabled();
  });
  const devToggle = $("#dev-tools-enabled");
  const devLinks = $("#dev-tools-links");
  scope.on(devToggle, "change", (ev) => {
    const on = ev.target.checked;
    setDevToolsEnabled(on);
    if (devLinks) devLinks.hidden = !on;
    setProfileSaveText("已自动保存 ✓");
  });
  scope.on(window, "wr:dev-tools-change", () => {
    const on = devToolsEnabled();
    devToggle.checked = on;
    if (devLinks) devLinks.hidden = !on;
  });
  const saveDomains = () => {
    $$("[data-domain]", $("#domains")).forEach((btn) =>
      btn.setAttribute("aria-pressed", focusDomains.has(btn.dataset.domain)),
    );
    $("#clear-focus-domains").disabled = focusDomains.size === 0;
    $("#domain-state").textContent = `${domainSummary(focusDomains.size)} · 保存中…`;
    save({ focus_domains: [...focusDomains] });
  };
  scope.on($("#clear-focus-domains"), "click", () => {
    focusDomains.clear();
    saveDomains();
  });
  scope.on($("#domains"), "click", (ev) => {
    const btn = ev.target.closest("[data-domain]");
    if (!btn) return;
    const id = btn.dataset.domain;
    focusDomains.has(id) ? focusDomains.delete(id) : focusDomains.add(id);
    saveDomains();
  });
  scope.on($("#vocab-test"), "click", () => vocabTest(scope));
  const pinShortcutBtn = $("#pin-children-shortcut", container);
  if (pinShortcutBtn) {
    scope.on(pinShortcutBtn, "click", () => {
      const ok = Boolean(window.easySinkHost?.pinChildrenShortcut?.());
      toast(ok ? "已请求添加「绘本空间」到手机桌面" : "当前桌面不支持固定快捷方式，可长按应用图标直达绘本");
    });
  }
  $$("[data-profile-theme]", container).forEach((btn) => {
    scope.on(btn, "click", () => {
      const next = btn.dataset.profileTheme;
      document.documentElement.dataset.theme = next;
      local.set("theme", next);
      window.easySinkHost?.invalidateHomeSnapshot?.();
      $$("[data-profile-theme]", container).forEach((el) => {
        const on = el.dataset.profileTheme === next;
        el.classList.toggle("is-active", on);
        el.setAttribute("aria-pressed", String(on));
      });
    });
  });
  const openOnboardingBtn = $("#my-open-onboarding", container);
  if (openOnboardingBtn) {
    scope.on(openOnboardingBtn, "click", () => {
      void import("./reader-guides.js").then(({ openGesturesOverview }) => {
        if (!scope.signal.aborted) openGesturesOverview(ctx);
      });
    });
  }
  const exportDiagBtn = $("#my-export-diag-log", container);
  if (exportDiagBtn) {
    scope.on(exportDiagBtn, "click", () => {
      void import("./diag-log.js").then(({ openDiagnosticExportSheet }) => {
        if (!scope.signal.aborted) openDiagnosticExportSheet();
      });
    });
  }
  const sourcesToggle = $("#my-open-sources", container);
  const sourcesPanel = $("#my-sources-panel", container);
  let sourcesMounted = false;
  const openSourcesPanel = async () => {
    if (!sourcesPanel) return;
    sourcesPanel.hidden = false;
    sourcesToggle?.setAttribute("aria-expanded", "true");
    if (!sourcesMounted) {
      sourcesMounted = true;
      const { mountBookSourceSearch } = await import("./book-source-search.js");
      if (scope.signal.aborted) return;
      mountBookSourceSearch(sourcesPanel, ctx, null, scope, {});
      // Open the library-connections management panel immediately inside 我的.
      const toggleBtn = $("#book-source-plugins-toggle", sourcesPanel);
      toggleBtn?.click();
      const innerBar = $(".book-source-bar", sourcesPanel);
      const innerPicks = $("#book-search-picks", sourcesPanel);
      if (innerBar) innerBar.hidden = true;
      if (innerPicks) innerPicks.hidden = true;
    }
  };
  if (sourcesToggle && sourcesPanel) {
    scope.on(sourcesToggle, "click", () => {
      if (sourcesPanel.hidden) {
        openSourcesPanel();
      } else {
        sourcesPanel.hidden = true;
        sourcesToggle.setAttribute("aria-expanded", "false");
      }
    });
    if (openSourcesInitially) {
      openSourcesPanel();
      requestAnimationFrame(() => sourcesPanel.scrollIntoView({ behavior: "smooth", block: "nearest" }));
    }
  }
  void import("./app-updates.js").then(({ renderAppUpdateCard }) => {
    if (!scope.signal.aborted) return renderAppUpdateCard(scope, $("#profile-extensions"));
  });
  await ctx.run("profile", { scope });
}
async function vocabTest(scope) {
  const root = $("#vocab-test-area");
  const draw = (q) => {
    if (scope.signal.aborted) return;
    if (q.finished) {
      invalidateReadingPrefetch();
      root.innerHTML = `<div class="notice">建议的阅读起点：${q.estimate.toLocaleString()} 词频门槛。已保存。<p class="muted">参考范围 ${q.range[0].toLocaleString()}–${q.range[1].toLocaleString()}；这不是精确词汇量。你可以直接阅读，再调整辅助。</p></div>`;
      return;
    }
    root.innerHTML = `<div class="gap card"><div class="meta">第 ${q.round} 轮 / 最多 ${q.max_rounds} 轮 · 已回答 ${q.progress} 题</div><h2 style="font:32px Georgia,serif;margin:20px 0">${e(q.question.word)}</h2><div class="row"><button data-answer="true">认识</button><button data-answer="false">不确定 / 不认识</button></div></div>`;
    $$("[data-answer]", root).forEach(
      (b) =>
        (b.onclick = async () => {
          const buttons = $$("[data-answer]", root);
          buttons.forEach((el) => (el.disabled = true));
          try {
            draw(
              await api("/vocab-test/answer", {
                method: "POST",
                body: {
                  session: q.session,
                  word: q.question.word,
                  known: b.dataset.answer === "true",
                },
                signal: scope.signal,
              }),
            );
          } catch (err) {
            if (err.name !== "AbortError") {
              toast(err.message, { error: true });
              buttons.forEach((el) => (el.disabled = false));
            }
          }
        }),
    );
  };
  try {
    draw(
      await api("/vocab-test/start", {
        method: "POST",
        body: {},
        signal: scope.signal,
      }),
    );
  } catch (err) {
    if (!scope.signal.aborted) root.innerHTML = errorBox(err);
  }
}
async function renderLabs(scope, container = ctx.root) {
  const isPhone = window.matchMedia?.("(max-width: 959px)")?.matches ?? false;
  const catalog = host.catalog.filter((p) => !(isPhone && p.id === "shortcuts"));
  container.innerHTML = `<div class="settings-layout"><div class="page-head"><div><div class="eyebrow">插件</div><h1>按需开启插件</h1><p>关闭立即生效，书籍、笔记与设置仍会保留。</p></div><span class="save-state" id="plugin-save" role="status">${catalog.filter((p) => p.enabled).length} / ${catalog.length} 已开启</span></div><div class="card">${catalog.map((p, i) => `<div class="plugin-row"><span class="number">${String(i + 1).padStart(2, "0")}</span><div class="description"><h3>${e(p.name)}</h3><p>${e(p.summary)}</p></div><input type="checkbox" class="switch" data-plugin="${p.id}" aria-label="${e(p.name)}" ${p.enabled ? "checked" : ""}></div>`).join("")}</div><p class="muted" style="font-size:13px">访问锁仅用于保护当前设备上的阅读空间。关闭后，打开即可直接阅读。</p><a class="text-button" href="#/profile">← 返回阅读偏好</a></div>`;
  scope.on(container, "change", async (ev) => {
    const box = ev.target.closest("[data-plugin]");
    if (!box) return;
    $$("[data-plugin]").forEach((b) => (b.disabled = true));
    $("#plugin-save").textContent = "应用中…";
    try {
      const { plugins } = await api(`/plugins/${box.dataset.plugin}`, {
        method: "PATCH",
        body: { enabled: box.checked },
      });
      invalidateReadingPrefetch();
      await host.sync(plugins);
      if (!scope.signal.aborted)
        $("#plugin-save").textContent = "已保存并生效 ✓";
    } catch (err) {
      box.checked = !box.checked;
      toast(err.message, { error: true });
      if (!scope.signal.aborted)
        $("#plugin-save").textContent = "保存失败，请重试";
    } finally {
      $$("[data-plugin]").forEach((b) => (b.disabled = false));
    }
  });
}
async function renderJobs(scope) {
  ctx.root.innerHTML =
    '<div class="page"><div class="page-head"><div><h1>后台任务</h1><p>已完成的分段会保留；失败后可以从断点继续。</p></div><a class="button" href="#/">回书架</a></div><div id="jobs-list"></div></div>';
  const labels = {
    queued: "等待中",
    running: "进行中",
    complete: "已完成",
    failed: "失败",
    cancelled: "已取消",
  };
  const update = async () => {
    try {
      const jobs = await api("/jobs", { signal: scope.signal });
      if (scope.signal.aborted) return;
      $("#jobs-list").innerHTML =
        jobs
          .map(
            (j) =>
              `<section class="card gap"><div class="row between"><h3>${j.kind === "translate" ? "中文翻译" : "增强注释"} · ${j.doc_ids.length} 章</h3><span class="meta">${labels[j.status]}</span></div><div class="progress-track"><div style="width:${(j.cursor / Math.max(1, j.total)) * 100}%"></div></div><p class="meta gap">${j.cursor} / ${j.total} 分段 ${e(j.error)}</p><div class="row">${["queued", "running"].includes(j.status) ? `<button data-job="${j.id}" data-action="cancel">取消任务</button>` : ""}${["failed", "cancelled"].includes(j.status) ? `<button data-job="${j.id}" data-action="retry">从断点重试</button>` : ""}<a class="text-button" href="#/read/${j.doc_ids[0]}">打开正文 →</a></div></section>`,
          )
          .join("") || '<div class="empty">还没有后台任务。</div>';
    } catch (err) {
      if (err.name !== "AbortError") toast(err.message, { error: true });
    }
  };
  await update();
  scope.interval(update, 2000);
  scope.on(ctx.root, "click", async (ev) => {
    const b = ev.target.closest("[data-job]");
    if (b) {
      b.disabled = true;
      try {
        await api(`/jobs/${b.dataset.job}/${b.dataset.action}`, {
          method: "POST",
        });
        await update();
      } catch (err) {
        toast(err.message, { error: true });
        b.disabled = false;
      }
    }
  });
}
function isCompactViewport() {
  return Boolean(window.matchMedia?.("(max-width: 959px)")?.matches);
}

function syncTopSearchForRoute(routeId) {
  const searchInput = $("#shelf-search");
  if (!searchInput) return;
  const compact = isCompactViewport() || Boolean(window.matchMedia?.("(pointer: coarse)")?.matches) || getHostPlatform() === "android";
  const placeholders = compact
    ? {
        now: "搜书名、作者或发现好书…",
        history: "搜书名、作者或发现好书…",
        library: "搜书架藏书或发现好书…",
        vocabulary: "搜索生词…",
        notes: "搜索笔记…",
        profile: "搜索设置项…",
        settings: "搜索设置项…",
        ai: "搜索 AI 与语音设置…",
        labs: "搜索插件…",
        "pdf-recycle": "搜索已删 PDF…",
        records: "搜书名、作者或发现好书…",
      }
    : {
        now: "搜索书房… ⌘K",
        history: "搜索书房… ⌘K",
        library: "搜索书房… ⌘K",
        vocabulary: "筛选我的生词… ⌘K",
        notes: "筛选我的笔记与摘录… ⌘K",
        profile: "搜索设置项… ⌘K",
        settings: "搜索设置项… ⌘K",
        ai: "搜索设置项… ⌘K",
        labs: "搜索设置项… ⌘K",
      };
  searchInput.placeholder = placeholders[routeId] || (compact ? "搜书名、作者或发现好书…" : "搜索书房… ⌘K");
  // Clear transient in-page filter text when switching across routes (except keeping desktop library handoff).
  if (searchInput.dataset.lastRoute && searchInput.dataset.lastRoute !== routeId && routeId !== "library") {
    searchInput.value = "";
  }
  searchInput.dataset.lastRoute = routeId;
}

function setupTopBar() {
  const newBtn = $("#new-reading");
  if (newBtn) newBtn.addEventListener("click", () => importText());

  const themeBtn = $("#study-theme-cycle");
  if (themeBtn) {
    const order = ["paper", "sepia", "night"];
    themeBtn.addEventListener("click", () => {
      if (!ctx.enabled("theme")) return;
      const cur = document.documentElement.dataset.theme || "paper";
      const next = order[(order.indexOf(cur) + 1) % order.length];
      document.documentElement.dataset.theme = next;
      local.set("theme", next);
    });
  }

  const searchInput = $("#shelf-search");
  if (searchInput) {
    const IN_PLACE_ROUTES = new Set([
      "vocabulary",
      "notes",
      "bookmarks",
      "collections",
      "search",
      "profile",
      "settings",
      "ai",
      "labs",
      "pdf-recycle",
    ]);
    syncTopSearchForRoute(document.body.dataset.studyRoute || "now");
    const openCompactSearch = (ev) => {
      if (!isCompactViewport()) return;
      const current = location.hash.replace(/^#\/?/, "").split(/[/?]/)[0] || "now";
      if (IN_PLACE_ROUTES.has(current)) return;
      ev.preventDefault();
      searchInput.blur();
      const q = searchInput.value.trim();
      const qs = new URLSearchParams({ from: current === "library" ? "library" : "now" });
      if (q) qs.set("q", q);
      ctx.navigate(`#/search?${qs.toString()}`);
    };
    searchInput.addEventListener("click", openCompactSearch);
    searchInput.addEventListener("input", () => {
      const current = location.hash.replace(/^#\/?/, "").split(/[/?]/)[0] || "now";
      if (IN_PLACE_ROUTES.has(current)) return;
      if (isCompactViewport()) {
        if (searchInput.value.trim()) {
          const qs = new URLSearchParams({
            from: current === "library" ? "library" : "now",
            q: searchInput.value.trim(),
          });
          ctx.navigate(`#/search?${qs.toString()}`);
        }
        return;
      }
      if (current !== "library" && searchInput.value.trim()) {
        ctx.navigate("#/library");
      }
    });
    searchInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        const current = location.hash.replace(/^#\/?/, "").split(/[/?]/)[0] || "now";
        if (IN_PLACE_ROUTES.has(current)) return;
        if (isCompactViewport()) {
          ev.preventDefault();
          const qs = new URLSearchParams({ from: current === "library" ? "library" : "now" });
          if (searchInput.value.trim()) qs.set("q", searchInput.value.trim());
          ctx.navigate(`#/search?${qs.toString()}`);
          return;
        }
        if (current !== "library") ctx.navigate("#/library");
      }
    });
  }

  window.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
      if (document.body.classList.contains("reading")) return;
      ev.preventDefault();
      searchInput?.focus();
      searchInput?.select();
    }
  });
}

setupTopBar();
window.addEventListener("hashchange", () => route());
syncDevTools();
try {
  await route({ initialBoot: true });
} catch (err) {
  ctx.root.innerHTML = `<div class="page"><h1>阅读空间暂时无法连接</h1>${errorBox(err)}<p>请检查本机 Web 服务是否已启动，然后刷新页面。</p></div>`;
} finally {
  requestAnimationFrame(() => {
    window.easySinkHost?.notifyFirstPaintReady?.();
    scheduleIdlePrewarm();
  });
}
