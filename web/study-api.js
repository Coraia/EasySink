import { api } from "./core.js";

/**
 * Centralized thin API/view-model adapter for Book-within-a-Book phase 1 (#185/#186).
 *
 * Rules:
 * - Prefer #185 endpoints/fields whenever present (200 with expected shape).
 * - Fall back ONLY on 404 or missing additive fields.
 * - Never silently swallow 5xx, network errors, or invalid data.
 * - Never fabricate statistics or mastery feedback that cannot be derived on old backends.
 */

function isPDF(book) {
  return book.source === "pdf" || Boolean(book.pdf);
}

function readingDocumentId(id) {
  if (typeof id !== "number" && typeof id !== "string") return null;
  const value = Number(id);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function pdfBookId(book) {
  return book.pdf?.book_id ?? book.book_id ?? book.id;
}

function pdfChapters(book) {
  return (Array.isArray(book.chapters) ? book.chapters : []).filter(
    (chapter) =>
      chapter.ready !== false &&
      chapter.reading_ready !== false &&
      readingDocumentId(chapter.doc_id) !== null,
  );
}

export function pdfReadingDocument(book, remembered = null) {
  if (book.pdf?.lifecycle === "recycled") {
    return { docId: null, continued: false };
  }
  const chapters = pdfChapters(book);
  const first =
    book.pdf && Object.hasOwn(book.pdf, "reading_doc_id")
      ? readingDocumentId(book.pdf.reading_doc_id)
      : (readingDocumentId(book.reading_doc_id) ??
        readingDocumentId(chapters[0]?.doc_id));
  const previous = readingDocumentId(remembered);
  const validPrevious =
    previous !== null &&
    (previous === first ||
      chapters.some((chapter) => readingDocumentId(chapter.doc_id) === previous));
  return { docId: validPrevious ? previous : first, continued: validPrevious };
}

// Asked only after a view finds nothing to show, to tell an empty library
// apart from an empty view. Picture books live in their own space.
export async function libraryIsEmpty({ signal } = {}) {
  const docs = await api("/documents", { signal });
  return !docs.some((doc) => doc.reading_space !== "children");
}

export async function apiOrNotFound(path, options) {
  try {
    const data = await api(path, options);
    return { status: 200, data };
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    if (err?.status === 404) return { status: 404, data: null };
    throw err;
  }
}

function maxTimestamp(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return a >= b ? a : b;
}

function extractFirstTextBlocks(doc, maxBlocks = 3, maxChars = 1100) {
  const blocks = Array.isArray(doc?.blocks) ? doc.blocks : [];
  const out = [];
  let chars = 0;
  for (const b of blocks) {
    const text = (b?.text || "").trim();
    if (!text) continue;
    out.push({ id: b.id, type: b.type || "paragraph", text });
    chars += text.length;
    if (out.length >= maxBlocks || chars >= maxChars) break;
  }
  return out;
}

/**
 * Fetch reading-now list for A1.
 * Only call when ctx.enabled("progress") is true.
 */
export async function fetchReadingNow(ctx, { limit = 5, signal } = {}) {
  const res = await apiOrNotFound(`/progress/reading-now?limit=${limit}`, { signal });
  if (res.status === 200) {
    if (!Array.isArray(res.data?.items)) {
      throw new Error("在读列表数据格式异常");
    }
    return { items: res.data.items, degraded: false };
  }

  // Honest derivation from legacy endpoints on 404.
  const libraryEnabled = ctx.enabled("library");
  const [progressList, positions, docs, logs, books] = await Promise.all([
    api("/progress", { signal }),
    api("/progress/positions", { signal }),
    api("/documents", { signal }),
    api("/reading-log", { signal }),
    libraryEnabled ? api("/library/books", { signal }) : Promise.resolve([]),
  ]);

  const ratioMap = new Map();
  for (const row of positions || []) {
    ratioMap.set(row.doc_id, Number(row.scroll_ratio || 0));
  }
  const updatedMap = new Map();
  for (const row of progressList || []) {
    updatedMap.set(row.doc_id, row.updated_at || null);
    if (!ratioMap.has(row.doc_id)) {
      ratioMap.set(row.doc_id, Number(row.scroll_ratio || 0));
    }
  }
  const finishedDocIds = new Set((logs || []).map((l) => l.doc_id));
  const docById = new Map(
    (docs || [])
      .filter((d) => d.reading_space !== "children")
      .map((d) => [d.id, d]),
  );

  const chapterToBook = new Map();
  const activeBooks = (books || []).filter(
    (b) => !String(b.source || "").startsWith("picturebook:") && b.pdf?.lifecycle !== "recycled",
  );
  for (const b of activeBooks) {
    for (const ch of b.chapters || []) {
      chapterToBook.set(ch.doc_id, b);
    }
    for (const ch of b.external?.digest_chapters || []) {
      chapterToBook.set(ch.doc_id, b);
    }
  }

  const items = [];
  const seenBooks = new Set();

  // Books with progress
  for (const b of activeBooks) {
    const chs = Array.isArray(b.chapters) ? b.chapters : [];
    if (!chs.length) continue;
    const allArchived = chs.every((ch) => docById.get(ch.doc_id)?.archived);
    if (allArchived) continue;
    const anyFinished = chs.some((ch) => finishedDocIds.has(ch.doc_id));
    const allAtEnd = chs.every((ch) => (ratioMap.get(ch.doc_id) ?? 0) >= 0.98);
    if (anyFinished || allAtEnd) continue;

    let bestChapter = null;
    let bestUpdated = null;
    let sumRatio = 0;
    let hasProgress = false;
    for (const ch of chs) {
      if (ratioMap.has(ch.doc_id)) {
        hasProgress = true;
        sumRatio += Math.min(1, Math.max(0, ratioMap.get(ch.doc_id)));
        const u = updatedMap.get(ch.doc_id) || "";
        if (!bestChapter || u > (bestUpdated || "")) {
          bestChapter = ch;
          bestUpdated = u;
        }
      }
    }
    if (!hasProgress || !bestChapter) continue;
    seenBooks.add(b.id);
    const ratio = ratioMap.get(bestChapter.doc_id) ?? 0;
    const bookPercent = Math.min(99, Math.round((sumRatio / chs.length) * 100));
    items.push({
      item_type: "book",
      book_id: b.id,
      doc_id: bestChapter.doc_id,
      title: b.title,
      author: b.author || "",
      source: b.source || "epub",
      chapter_index: bestChapter.idx ?? 0,
      chapter_count: b.chapter_count || chs.length,
      chapter_title: bestChapter.title || "",
      scroll_ratio: ratio,
      book_percent: bookPercent,
      snippet: "",
      updated_at: bestUpdated || null,
    });
  }

  // Standalone documents with progress
  for (const d of docById.values()) {
    if (d.archived || chapterToBook.has(d.id)) continue;
    if (finishedDocIds.has(d.id)) continue;
    if (!ratioMap.has(d.id)) continue;
    const ratio = ratioMap.get(d.id) ?? 0;
    if (ratio >= 0.98) continue;
    items.push({
      item_type: "article",
      book_id: null,
      doc_id: d.id,
      title: d.title,
      author: d.author || "",
      source: d.source || "text",
      chapter_index: null,
      chapter_count: null,
      chapter_title: "",
      scroll_ratio: ratio,
      book_percent: Math.min(99, Math.round(ratio * 100)),
      snippet: "",
      updated_at: updatedMap.get(d.id) || d.created_at || null,
    });
  }

  items.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
  return { items: items.slice(0, limit), degraded: true };
}

/**
 * Fetch resume excerpt for A1 left page; falls back to opening paragraphs if no resume position.
 */
export async function fetchProgressExcerpt(docId, { signal } = {}) {
  const res = await apiOrNotFound(`/documents/${docId}/progress/excerpt`, { signal });
  if (res.status === 200) {
    return res.data;
  }
  return fetchOpeningExcerpt(docId, { signal });
}

/**
 * Fetch opening paragraphs for a document (used when progress plugin is disabled or doc is unread).
 */
export async function fetchOpeningExcerpt(docId, { signal } = {}) {
  const doc = await api(`/documents/${docId}?compact=true`, { signal });
  return {
    doc_id: doc.id,
    title: doc.title,
    version: doc.version,
    scroll_ratio: 0,
    updated_at: doc.created_at || null,
    resume: null,
    blocks: extractFirstTextBlocks(doc),
  };
}

/**
 * Fetch full catalog (books + standalone articles + archived) with unified reading_state.
 * Prefers #185 reading_state / progress_percent / last_read_at when present;
 * derives faithfully from /api/progress/positions + /api/reading-log when absent.
 */
export async function fetchCatalog(ctx, { signal } = {}) {
  const libraryEnabled = ctx.enabled("library");
  const progressEnabled = ctx.enabled("progress");

  const [docsRaw, booksResult, recycleResult] = await Promise.all([
    api("/documents", { signal }),
    libraryEnabled
      ? api("/library/books", { signal })
      : Promise.resolve([]),
    libraryEnabled && ctx.enabled("pdf")
      ? apiOrNotFound("/pdf/recycle", { signal })
      : Promise.resolve({ status: 404, data: null }),
  ]);

  const docs = (docsRaw || []).filter((d) => d.reading_space !== "children");
  const books = booksResult || [];
  const recycledBooks = Array.isArray(recycleResult?.data?.books) ? recycleResult.data.books : [];

  const knownRecycled = books.filter((b) => isPDF(b) && b.pdf?.lifecycle === "recycled");
  knownRecycled.push(...recycledBooks);
  const recycledBookIds = new Set(knownRecycled.map((b) => String(pdfBookId(b))));
  const recycledDocIds = new Set();
  for (const b of knownRecycled) {
    for (const ch of b.chapters || []) {
      const id = readingDocumentId(ch.doc_id);
      if (id !== null) recycledDocIds.add(id);
    }
    const rId = readingDocumentId(b.pdf?.reading_doc_id);
    if (rId !== null) recycledDocIds.add(rId);
  }

  const activeDocs = docs.filter((d) => !recycledDocIds.has(readingDocumentId(d.id)));
  const activeBooks = books.filter(
    (b) =>
      !String(b.source || "").startsWith("picturebook:") &&
      (!isPDF(b) || !recycledBookIds.has(String(pdfBookId(b)))),
  );

  // Check if #185 reading_state fields are already provided by the backend.
  const hasNativeState =
    (activeBooks.length > 0 && Object.hasOwn(activeBooks[0], "reading_state")) ||
    (activeDocs.length > 0 && Object.hasOwn(activeDocs[0], "reading_state"));

  let ratioMap = new Map();
  let updatedMap = new Map();
  let finishedAtMap = new Map();

  if (!hasNativeState) {
    const [logs, progressList, positions] = await Promise.all([
      api("/reading-log", { signal }),
      progressEnabled ? api("/progress", { signal }) : Promise.resolve([]),
      progressEnabled ? api("/progress/positions", { signal }) : Promise.resolve([]),
    ]);
    for (const l of logs || []) {
      const ts = l.finished_at || l.created_at || null;
      finishedAtMap.set(l.doc_id, maxTimestamp(finishedAtMap.get(l.doc_id), ts));
    }
    for (const row of positions || []) {
      ratioMap.set(row.doc_id, Number(row.scroll_ratio || 0));
    }
    for (const row of progressList || []) {
      updatedMap.set(row.doc_id, row.updated_at || null);
      if (!ratioMap.has(row.doc_id)) {
        ratioMap.set(row.doc_id, Number(row.scroll_ratio || 0));
      }
    }
  }

  const chapterDocIds = new Set();
  for (const b of books) {
    for (const ch of b.chapters || []) {
      const id = readingDocumentId(ch.doc_id);
      if (id !== null) chapterDocIds.add(id);
    }
    for (const ch of b.external?.digest_chapters || []) {
      const id = readingDocumentId(ch.doc_id);
      if (id !== null) chapterDocIds.add(id);
    }
    if (isPDF(b)) {
      const rId = pdfReadingDocument(b).docId;
      if (rId !== null) chapterDocIds.add(rId);
    }
  }

  const docById = new Map(activeDocs.map((d) => [d.id, d]));

  const catalogBooks = activeBooks
    .filter((b) => {
      const chs = Array.isArray(b.chapters) ? b.chapters : [];
      if (!chs.length) return true;
      return !chs.every((ch) => docById.get(ch.doc_id)?.archived);
    })
    .map((b) => {
      if (hasNativeState && Object.hasOwn(b, "reading_state")) {
        return {
          ...b,
          item_type: "book",
          book_id: b.id,
          is_pdf: isPDF(b),
          reading_state: b.reading_state,
          progress_percent: Number(b.progress_percent ?? 0),
          last_read_at: b.last_read_at || null,
        };
      }
      const chs = Array.isArray(b.chapters) ? b.chapters : [];
      let state = "unread";
      let percent = 0;
      let lastReadAt = null;
      let anyFinished = false;
      let allAtEnd = chs.length > 0;
      let anyProgress = false;
      let sumRatio = 0;

      for (const ch of chs) {
        const finAt = finishedAtMap.get(ch.doc_id);
        if (finAt !== undefined) {
          anyFinished = true;
          lastReadAt = maxTimestamp(lastReadAt, finAt);
        }
        if (progressEnabled && ratioMap.has(ch.doc_id)) {
          anyProgress = true;
          const r = Math.min(1, Math.max(0, ratioMap.get(ch.doc_id)));
          sumRatio += r;
          if (r < 0.98) allAtEnd = false;
          lastReadAt = maxTimestamp(lastReadAt, updatedMap.get(ch.doc_id));
        } else {
          allAtEnd = false;
        }
      }

      if (anyFinished || (progressEnabled && allAtEnd)) {
        state = "finished";
        percent = 100;
      } else if (progressEnabled && anyProgress) {
        state = "reading";
        percent = Math.min(99, Math.round((sumRatio / Math.max(1, chs.length)) * 100));
      }

      return {
        ...b,
        item_type: "book",
        book_id: b.id,
        is_pdf: isPDF(b),
        reading_state: state,
        progress_percent: percent,
        last_read_at: lastReadAt,
      };
    });

  const standaloneDocs = activeDocs.filter((d) => !d.archived && !chapterDocIds.has(d.id));
  const archivedDocs = activeDocs.filter((d) => d.archived);

  const catalogArticles = standaloneDocs.map((d) => {
    if (hasNativeState && Object.hasOwn(d, "reading_state")) {
      return {
        ...d,
        item_type: "article",
        book_id: null,
        doc_id: d.id,
        is_pdf: false,
        reading_state: d.reading_state,
        progress_percent: Number(d.progress_percent ?? 0),
        last_read_at: d.last_read_at || null,
      };
    }
    const finAt = finishedAtMap.get(d.id);
    const hasProg = progressEnabled && ratioMap.has(d.id);
    const ratio = hasProg ? Math.min(1, Math.max(0, ratioMap.get(d.id))) : 0;
    let state = "unread";
    let percent = 0;
    let lastReadAt = finAt || null;
    if (hasProg) lastReadAt = maxTimestamp(lastReadAt, updatedMap.get(d.id));

    if (finAt !== undefined || (progressEnabled && ratio >= 0.98)) {
      state = "finished";
      percent = 100;
    } else if (hasProg) {
      state = "reading";
      percent = Math.min(99, Math.round(ratio * 100));
    }

    return {
      ...d,
      item_type: "article",
      book_id: null,
      doc_id: d.id,
      is_pdf: false,
      reading_state: state,
      progress_percent: percent,
      last_read_at: lastReadAt,
    };
  });

  return {
    items: [...catalogBooks, ...catalogArticles],
    archived: archivedDocs,
    degraded: !hasNativeState,
  };
}

export async function fetchStudyCollections(kind, { signal, q = "" }) {
  const items = [];
  let total;
  const params = new URLSearchParams({ kind, limit: "200" });
  if (q) params.set("q", q);
  while (true) {
    params.set("offset", String(items.length));
    const page = await api(`/collections?${params}`, { signal });
    total ??= page.total ?? page.items.length;
    if ((page.total != null && total !== page.total) || (!page.items.length && items.length < total)) {
      throw new Error("收藏列表已变化，请刷新重试");
    }
    items.push(...page.items);
    if (items.length >= total) return { ...page, items, total };
  }
}

export async function jumpToCollection(ctx, recordId, signal) {
  const source = await api(`/collections/${encodeURIComponent(recordId)}/source`, { signal });
  if (signal.aborted) return;
  if (!source.available) throw new Error(source.reason || "无法可靠定位原文");
  ctx.jump(source.doc_id, source.anchor);
}

export async function fetchVocabularyWords({ all = false, limit = 200, offset = 0, q = "", signal } = {}) {
  const params = new URLSearchParams({ kind: "word", limit: String(limit), offset: String(offset) });
  if (q) params.set("q", q);
  const data = all
    ? await fetchStudyCollections("word", { signal, q })
    : await api(`/collections?${params}`, { signal });
  const items = Array.isArray(data?.items) ? data.items : [];
  const total = Number(data?.total ?? items.length);
  const weekNewCountAvailable = typeof data?.week_new_count === "number";
  const weekNewCount = weekNewCountAvailable ? data.week_new_count : null;
  const understoodAvailable =
    items.length > 0
      ? items.every((item) => Object.hasOwn(item, "understood"))
      : weekNewCountAvailable;

  return {
    items,
    total,
    weekNewCount,
    weekNewCountAvailable,
    understoodAvailable,
  };
}

/**
 * Submit contextual mastery feedback (true or false; never null).
 */
export async function updateWordFeedback(docId, anchor, understood) {
  return api("/collections/feedback", {
    method: "POST",
    body: {
      doc_id: docId,
      anchor,
      understood: Boolean(understood),
    },
  });
}

/**
 * Fetch stats summary for A5 (space="standard", days=7) and A6 (space="children", days=1).
 * Returns { available: false } on 404 (old backend); throws on 5xx / network errors.
 */
export async function fetchStatsSummary({ days = 7, space = "standard", signal } = {}) {
  const tzOffset = -new Date().getTimezoneOffset();
  const params = new URLSearchParams({
    days: String(days),
    space,
    tz_offset_minutes: String(tzOffset),
  });
  const res = await apiOrNotFound(`/stats/summary?${params}`, { signal });
  if (res.status === 404) {
    return { available: false, reason: "backend_upgrade_required", data: null };
  }
  const data = res.data;
  if (!data || typeof data.period_seconds !== "number" || !Array.isArray(data.daily)) {
    throw new Error("阅读统计数据格式异常");
  }
  return { available: true, reason: null, data };
}
