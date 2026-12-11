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

export function bookStyle(item) {
  const key = item?.title || String(item?.book_id ?? item?.doc_id ?? item?.id ?? "");
  return CLOTH_PALETTE[hashTitle(key) % CLOTH_PALETTE.length];
}

export function renderMiniCover(item) {
  const style = bookStyle(item);
  const title = (item?.title || "").trim();
  const shortTitle = title.length > 26 ? `${title.slice(0, 24)}…` : title;
  return `<div class="mini-cover" style="--cloth-bg:${style.bg};--cloth-ink:${style.ink}" aria-hidden="true"><span class="mini-cover-spine"></span><span class="mini-cover-title">${e(shortTitle)}</span></div>`;
}
