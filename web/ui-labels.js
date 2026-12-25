import { contextText, explanationText } from "./collections-store.js";

/** Shared selector for overlays/modals that must pause Android PixelCopy cold-start snapshots. */
export const SNAPSHOT_BLOCKERS =
  "dialog[open], .study-turn-layer, #toast:not([hidden]), #easysink-coach, #easysink-onboarding";

const FRONT_MATTER_RE =
  /^(?:from the .+ library|christian classics ethereal library|project gutenberg|standard ebooks|title\s*page|copyright|table of contents|contents|preface|foreword|by\b|目录|版权|扉页)/i;
const BOILERPLATE_RE =
  /all rights reserved|permission to reproduce|contact ccel|calvin\.edu|project gutenberg|standard ebooks|distributed under|creative commons|isbn[\s:-]*\d|library of congress/i;

export function normalizeComparable(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim();
}

export function isMeaningfulChapterTitle(chapterTitle, title, author = "") {
  const ch = String(chapterTitle || "").trim();
  if (!ch) return false;
  if (FRONT_MATTER_RE.test(ch)) return false;
  const nCh = normalizeComparable(ch);
  const nTitle = normalizeComparable(title);
  const nAuthor = normalizeComparable(author);
  if (!nCh) return false;
  if (nTitle && (nCh === nTitle || nTitle.startsWith(nCh) || nCh.startsWith(nTitle))) return false;
  if (nAuthor && nCh === nAuthor) return false;
  return true;
}

export function isFrontMatterBlock(text, title = "", author = "") {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return true;
  if (FRONT_MATTER_RE.test(clean) && clean.length < 120) return true;
  if (BOILERPLATE_RE.test(clean) && clean.length < 280) return true;
  const nText = normalizeComparable(clean);
  const nTitle = normalizeComparable(title);
  const nAuthor = normalizeComparable(author);
  if (nTitle && (nText === nTitle || (clean.length < 60 && nText.includes(nTitle)))) return true;
  if (nAuthor && (nText === nAuthor || nText === `by${nAuthor}`)) return true;
  if (/^by\.?$/i.test(clean)) return true;
  return false;
}

/**
 * Pick readable preview paragraphs for an UNREAD Hero card without ever altering
 * actual reading positions. Skips publisher/copyright/title-stub front matter when
 * richer prose blocks exist in the opening window.
 */
export function pickPreviewBlocks(blocks, { title = "", author = "", maxBlocks = 3, maxChars = 900 } = {}) {
  const list = Array.isArray(blocks) ? blocks : [];
  const raw = [];
  const clean = [];
  for (const b of list) {
    const text = String(b?.text || "").trim();
    if (!text) continue;
    const entry = { id: b.id, type: b.type || "paragraph", text };
    if (raw.length < maxBlocks) raw.push(entry);
    const isHeading = /^h[1-6]|heading|title/i.test(String(b?.type || ""));
    if (isHeading && text.length < 48) continue;
    if (isFrontMatterBlock(text, title, author)) continue;
    if (text.length < 32 && clean.length === 0) continue;
    clean.push(entry);
    if (clean.length >= maxBlocks) break;
  }
  const chosen = clean.length
    ? clean
    : raw.filter((b) => !isFrontMatterBlock(b.text, title, author));
  const out = [];
  let chars = 0;
  for (const item of chosen) {
    out.push(item);
    chars += item.text.length;
    if (out.length >= maxBlocks || chars >= maxChars) break;
  }
  return out;
}

/** Reader-facing Hero metadata (zero DB type fallbacks, deduplicated subtitle). */
export function heroMetadata(item, { hasProgress = false } = {}) {
  const percent = Math.max(0, Math.min(100, Math.round(item?.book_percent || 0)));
  const author = String(item?.author || "").trim();
  const chapterTitle = String(item?.chapter_title || "").trim();
  const validChapter = isMeaningfulChapterTitle(chapterTitle, item?.title, author) ? chapterTitle : "";
  const subtitle = author || validChapter || "";

  let progressText = "";
  if (hasProgress) {
    if (item?.item_type === "book" && item.chapter_index != null && item.chapter_count) {
      progressText = percent >= 2
        ? `第 ${item.chapter_index + 1} / ${item.chapter_count} 章 · ${percent}%`
        : `第 ${item.chapter_index + 1} / ${item.chapter_count} 章`;
    } else if (percent >= 2) {
      progressText = `已读 ${percent}%`;
    } else {
      progressText = "刚开始";
    }
  } else if (item?.item_type === "book" && item.chapter_count > 1) {
    progressText = `共 ${item.chapter_count} 章`;
  }

  return {
    kicker: hasProgress ? "继续阅读" : "从这里开始",
    subtitle,
    progressText,
    percent: hasProgress ? percent : 0,
    showBar: hasProgress && percent >= 1,
    ctaLabel: hasProgress ? "继续读 ›" : "开始读 ›",
  };
}

/** Clean 1-line subtitle under a mobile shelf cover. Never emits DB fallbacks like "文章" or "书籍". */
export function bookMetaLine(item) {
  const author = String(item?.author || "").trim();
  if (author) return author;
  if (item?.chapter_count > 1) return `共 ${item.chapter_count} 章`;
  return "";
}

/** Reader-facing shelf status badge. Default unread stays calm (no "未读" stamp); <2% shows "刚开始". */
export function readingStateBadge(item) {
  if (item?.reading_state === "reading") {
    const pct = Math.round(item.progress_percent || 0);
    return {
      text: pct >= 2 ? `${pct}%` : "刚开始",
      cls: "is-reading",
      percent: pct >= 1 ? Math.min(100, pct) : 0,
      isNew: false,
    };
  }
  if (item?.reading_state === "finished") {
    return { text: "✓ 读完", cls: "is-done", percent: 100, isNew: false };
  }
  const createdMs = Date.parse(item?.created_at || "");
  const isNew = Number.isFinite(createdMs) && Date.now() - createdMs <= 7 * 24 * 3600 * 1000;
  return { text: "", cls: "is-unread", percent: 0, isNew };
}

/**
 * Tri-state mastery presentation honoring #185 (null !== false) without exposing DB jargon ("未反馈").
 * - null/undefined -> "标为懂了" (explicit action prompt, zero fake conclusion)
 * - false          -> "还需巩固"
 * - true           -> "✓ 已懂"
 */
export function masteryPresentation(understood) {
  if (understood === true) {
    return {
      state: "yes",
      label: "✓ 已懂",
      ariaPressed: "true",
      title: "点按改回还需巩固",
    };
  }
  if (understood === false) {
    return {
      state: "no",
      label: "还需巩固",
      ariaPressed: "false",
      title: "点按标为已懂",
    };
  }
  return {
    state: "unset",
    label: "标为懂了",
    ariaPressed: "false",
    title: "点按标为已懂",
  };
}

/** Primary meaning for vocab cards and resurface cards; omits noisy "基础词注" enum label. */
export function primaryMeaning(item) {
  if (item?.my_meaning && item.my_meaning.trim()) {
    return { label: "我的", text: item.my_meaning.trim() };
  }
  const expText = explanationText(item?.explanation);
  if (expText) {
    const kind = item?.explanation?.kind;
    return {
      label: kind === "context" ? "语境" : "",
      text: expText,
    };
  }
  if (item?.dictionary_meaning && String(item.dictionary_meaning).trim()) {
    return { label: "", text: String(item.dictionary_meaning).trim() };
  }
  return null;
}

/** Extract the single sentence surrounding a saved quote from its paragraph context snapshot. */
export function contextSentence(item) {
  const text = typeof item?.context === "string" ? item.context : contextText(item?.context);
  const quote = item?.quote || "";
  if (!text || !quote) return text || "";
  const lead = (item?.anchor?.prefix || "").slice(-24);
  const withLead = lead ? text.indexOf(lead + quote) : -1;
  const at = withLead >= 0 ? withLead + lead.length : text.indexOf(quote);
  if (at < 0) return contextText(item?.context);
  const boundary = /[.!?。！？]["”’)]?\s|\n/g;
  let start = 0;
  for (const m of text.slice(0, at).matchAll(boundary)) start = m.index + m[0].length;
  boundary.lastIndex = at + quote.length;
  const end = boundary.exec(text);
  return text.slice(start, end ? end.index + end[0].trimEnd().length : text.length).trim();
}

/** Safely highlight the target word inside an escaped context sentence. */
export function highlightWordHtml(sentence, quote, escapeFn) {
  const s = String(sentence || "");
  const q = String(quote || "").trim();
  if (!s || !q || q.length > 48) return escapeFn(s);
  const idx = s.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return escapeFn(s);
  return `${escapeFn(s.slice(0, idx))}<b class="vocab-hit">${escapeFn(s.slice(idx, idx + q.length))}</b>${escapeFn(s.slice(idx + q.length))}`;
}

export function noteTypeLabel(type) {
  if (type === "excerpt") return "划线";
  if (type === "bookmark") return "书签";
  return "想法";
}
