import { e } from "./core.js";

// 12 curated hardcover cloth binding tones (high-contrast text on each).
const CLOTH_PALETTE = [
  { bg: "#9e472c", ink: "#f9f1e4" }, // terracotta
  { bg: "#4e6d84", ink: "#f4f7f8" }, // slate blue
  { bg: "#2e523f", ink: "#eff4ec" }, // forest green
  { bg: "#22364d", ink: "#eef2f6" }, // deep navy
  { bg: "#8c6633", ink: "#fbf5e8" }, // warm ochre
  { bg: "#6f3340", ink: "#faf0f0" }, // burgundy
  { bg: "#4d6759", ink: "#f2f6f2" }, // sage
  { bg: "#3f4448", ink: "#f1f2f3" }, // charcoal
  { bg: "#573d5c", ink: "#f6f0f7" }, // plum
  { bg: "#556138", ink: "#f5f7ec" }, // moss
  { bg: "#854836", ink: "#faf1ec" }, // rust
  { bg: "#354668", ink: "#eff3f9" }, // indigo
];

function hashTitle(text) {
  let h = 2166136261;
  const s = String(text || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const COVER_TEMPLATES = ["framed", "ruled"];

export function bookStyle(item) {
  const key = item?.title || String(item?.book_id ?? item?.doc_id ?? item?.id ?? "");
  const hash = hashTitle(key);
  return {
    ...CLOTH_PALETTE[hash % CLOTH_PALETTE.length],
    template: COVER_TEMPLATES[(hash >>> 4) % COVER_TEMPLATES.length],
  };
}

function cleanCoverTitle(rawTitle) {
  let title = String(rawTitle || "").trim();
  if (!title) return "";
  title = title.replace(/\.(?:pdf|epub|txt|md)$/i, "").trim();
  const arxivLead = title.match(/^arxiv[-_.\s]*(\d{4}\.\d+(?:v\d+)?)(?:[-_.\s]+(.*))?$/i);
  if (arxivLead) {
    const rest = (arxivLead[2] || "").trim();
    title = rest ? rest : `arXiv ${arxivLead[1]}`;
  }
  if (title.includes("_")) {
    title = title.replace(/_+/g, " ");
  } else if (!/\s/.test(title) && (title.match(/-/g) || []).length >= 2) {
    title = title.replace(/-+/g, " ");
  }
  return title.replace(/\s+/g, " ").trim();
}

function visualLength(text) {
  let length = 0;
  for (const ch of String(text || "")) {
    length += /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch) ? 1.8 : 1;
  }
  return length;
}

function splitCoverTitle(rawTitle, explicitAuthor) {
  const title = cleanCoverTitle(rawTitle);
  const author = String(explicitAuthor || "").trim();
  if (author || visualLength(title) <= 22) {
    return { mainTitle: title, sub: author };
  }
  const byMatch = title.match(/^(.{6,36}?)\s+by\s+(.{2,32})$/i);
  if (byMatch) {
    return { mainTitle: byMatch[1].trim(), sub: byMatch[2].trim() };
  }
  const sepMatch = title.match(/^(.{4,36}?)(?:\s*[:：]\s*|\s+[—–-]\s+)(.{2,})$/);
  if (sepMatch) {
    return { mainTitle: sepMatch[1].trim(), sub: sepMatch[2].trim() };
  }
  return { mainTitle: title, sub: "" };
}

export function renderMiniCover(item) {
  const style = bookStyle(item);
  const { mainTitle, sub } = splitCoverTitle(item?.title, item?.author);
  const vis = visualLength(mainTitle);
  const size = vis <= 9 ? "short" : vis <= 20 ? "medium" : "long";
  return `<div class="mini-cover" data-cover-template="${style.template}" data-title-size="${size}" style="--cloth-bg:${style.bg};--cloth-ink:${style.ink}" aria-hidden="true">
    <span class="mini-cover-spine"></span>
    <span class="mini-cover-frame"></span>
    <span class="mini-cover-body">
      <span class="mini-cover-title">${e(mainTitle)}</span>
      <span class="mini-cover-rule"></span>
      ${sub ? `<small class="mini-cover-author">${e(sub)}</small>` : '<span class="mini-cover-ornament"></span>'}
    </span>
  </div>`;
}
