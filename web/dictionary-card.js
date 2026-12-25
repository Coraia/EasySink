import { e } from "./core.js";

const usableSenses = dictionary => (Array.isArray(dictionary?.senses) ? dictionary.senses : [])
  .filter(sense => typeof sense?.text === "string" && sense.text.trim());

// ECDICT domain lines often repeat the general meaning verbatim
// ("n. 气压计" / "[化] 气压计"). Drop a Chinese sense whose every comma
// alternative already appeared in an earlier sense.
const dedupeChineseSenses = senses => {
  const seen = new Set();
  const out = [];
  for (const sense of senses) {
    if (sense.language !== "zh") {
      out.push(sense);
      continue;
    }
    const alternatives = sense.text.split(/[,，;；]/).map(part => part.trim()).filter(Boolean);
    const fresh = alternatives.filter(part => !seen.has(part));
    alternatives.forEach(part => seen.add(part));
    if (!fresh.length) continue;
    out.push(fresh.length === alternatives.length
      ? sense
      : { ...sense, text: fresh.join(",") });
  }
  return out;
};

// Cross-occurrence feedback uses source dictionary definitions only. A raw
// label such as "n." and an adopted occurrence explanation are not definitions.
export function dictionaryAnnotationNote(item) {
  if (item.dictionary) {
    const senses = usableSenses(item.dictionary);
    return (senses.find(sense => sense.language === "zh") || senses[0])?.text.trim() || "";
  }
  // Inline notes can be stale or just a raw part-of-speech label. Their lookup
  // publishes dictionary-record when structured definitions become available.
  return "";
}

const ABBREV_RE = /(?:^|[\s(])(?:Mr|Mrs|Ms|Dr|Prof|Rev|Sr|Jr|St|vs|etc|e\.g|i\.e|No|Vol|Ch|cf|pp|Fig|Eq|[A-Z])$/i;
const CLOSING_PUNCT_RE = /^["'”’)\]]+/;

function isSentenceBoundary(text, idx) {
  const ch = text[idx];
  if (ch === "\n" || ch === "。" || ch === "！" || ch === "？") return true;
  if (ch === "!" || ch === "?") {
    const after = text.slice(idx + 1).replace(CLOSING_PUNCT_RE, "");
    return !after || /^\s/.test(after);
  }
  if (ch === ".") {
    // Preserve decimal numbers like 3.14 and ellipses.
    if (idx > 0 && /\d/.test(text[idx - 1]) && idx + 1 < text.length && /\d/.test(text[idx + 1])) {
      return false;
    }
    if (text[idx + 1] === "." || (idx > 0 && text[idx - 1] === ".")) return false;
    const after = text.slice(idx + 1).replace(CLOSING_PUNCT_RE, "");
    if (after && !/^\s/.test(after)) return false;
    // Preserve common abbreviations (Dr., Mr., e.g., L., etc.).
    const prefix = text.slice(Math.max(0, idx - 12), idx);
    if (ABBREV_RE.test(prefix)) return false;
    return true;
  }
  return false;
}

export function extractContextSentence(blocks, anchor) {
  if (!Array.isArray(blocks) || !anchor?.block_id) return null;
  const block = blocks.find((b) => b.id === anchor.block_id);
  const text = typeof block?.text === "string" ? block.text : "";
  if (!text) return null;
  const start = Math.max(0, Math.min(text.length, Number(anchor.start) || 0));
  const end = Math.max(start, Math.min(text.length, Number(anchor.end) || start));
  if (end <= start) return null;

  // Expand left/right to natural sentence boundaries without splitting decimals/abbreviations.
  let sentStart = 0;
  for (let i = start - 1; i >= 0; i--) {
    if (isSentenceBoundary(text, i)) {
      const closing = text.slice(i + 1).match(CLOSING_PUNCT_RE)?.[0]?.length || 0;
      sentStart = i + 1 + closing;
      break;
    }
  }
  while (sentStart < start && /\s/.test(text[sentStart])) sentStart++;

  let sentEnd = text.length;
  for (let i = end; i < text.length; i++) {
    if (isSentenceBoundary(text, i)) {
      const closing = text.slice(i + 1).match(CLOSING_PUNCT_RE)?.[0]?.length || 0;
      sentEnd = Math.min(text.length, i + 1 + closing);
      break;
    }
  }
  while (sentEnd > end && /\s/.test(text[sentEnd - 1])) sentEnd--;

  // Clamp very long clauses cleanly around the target word.
  const MAX_SIDE = 96;
  let prefixEllipsis = false;
  let suffixEllipsis = false;
  if (start - sentStart > MAX_SIDE) {
    const cut = text.indexOf(" ", start - MAX_SIDE);
    sentStart = cut >= 0 && cut < start ? cut + 1 : start - MAX_SIDE;
    prefixEllipsis = true;
  }
  if (sentEnd - end > MAX_SIDE) {
    const cut = text.lastIndexOf(" ", end + MAX_SIDE);
    sentEnd = cut > end ? cut : end + MAX_SIDE;
    suffixEllipsis = true;
  }

  const before = text.slice(sentStart, start);
  const hit = text.slice(start, end);
  const after = text.slice(end, sentEnd);
  if (!hit.trim()) return null;
  return { before, hit, after, prefixEllipsis, suffixEllipsis };
}

export function renderContextSentence(pop, blocks, anchor) {
  if (!pop || !pop.isConnected) return;
  const ctx = extractContextSentence(blocks, anchor);
  let node = pop.querySelector(".word-example-sentence");
  if (!ctx) {
    node?.remove();
    return;
  }
  if (!node) {
    node = document.createElement("div");
    node.className = "word-example-sentence";
    const anchorEl = pop.querySelector(".dictionary-candidates") || pop.querySelector(".meaning") || pop.querySelector(".word-card-title");
    anchorEl?.after(node);
  }
  node.innerHTML = `<span class="word-example-label">书中例句</span><p class="word-example-text" lang="en">${ctx.prefixEllipsis ? "…" : ""}${e(ctx.before)}<mark class="word-example-hit">${e(ctx.hit)}</mark>${e(ctx.after)}${ctx.suffixEllipsis ? "…" : ""}</p>`;
}

// These are source dictionary candidates, never an inferred contextual sense.
// Keep Chinese and English lines independent: ECDICT does not align them.
export function renderDictionaryCard(pop, item) {
  const dictionary = item.dictionary;
  if (!dictionary || !pop.isConnected) return;
  let body = pop.querySelector(".dictionary-candidates");
  if (!body) {
    body = document.createElement("section");
    body.className = "dictionary-candidates";
    pop.querySelector(".meaning").after(body);
  }
  const senses = dedupeChineseSenses(usableSenses(dictionary));
  const chinese = senses.filter(sense => sense.language === "zh");
  const english = senses.filter(sense => sense.language === "en");
  const retained = item.source === "context-retained" || item.source === "model";
  const meaning = pop.querySelector(".meaning");
  meaning.hidden = !retained;
  const oldDetail = pop.querySelector(".word-gloss-detail") || pop.querySelector(":scope > p.muted");
  if (oldDetail) oldDetail.hidden = !retained;
  const line = sense => {
    const labels = [...new Set([sense.pos, ...(sense.labels || []), ...(sense.domains || [])].filter(Boolean))];
    return `<li>${labels.length ? `<span class="dictionary-label">${e(labels.join(" · "))}</span>` : ""}<span lang="${sense.language === "en" ? "en" : "zh-CN"}">${e(sense.text || sense.raw)}</span></li>`;
  };
  const preferred = chinese.length ? chinese : english;
  const source = dictionary.source?.name || "本地词典";
  const anchor = item.anchor;
  const words = anchor && (!anchor.segments?.length || anchor.segments.length === 1)
    ? [...anchor.quote.matchAll(/[A-Za-z\uFB00-\uFB06]+(?:['’-][A-Za-z\uFB00-\uFB06]+)*/g)] : [];
  body.innerHTML = `<div class="dictionary-caption">${e(source)} · 通用候选${dictionary.headword && dictionary.headword.toLowerCase() !== String(item.text).toLowerCase() ? ` · ${e(dictionary.headword)}` : ""}</div>
    ${!chinese.length ? `<p class="dictionary-missing">${english.length ? "暂无中文义项，以下保留英文释义。" : "词库暂无可靠释义，可主动解释此处用法。"}</p>` : ""}
    <ul class="dictionary-senses">${preferred.slice(0, 2).map(line).join("")}</ul>
    ${senses.length > 0 || dictionary.raw_detail ? `<details class="dictionary-full"><summary>完整义项与来源</summary>${chinese.length ? `<div class="dictionary-caption">中文候选</div><ul class="dictionary-senses">${chinese.map(line).join("")}</ul>` : ""}${english.length ? `<div class="dictionary-caption">英文候选 · 不与中文逐条对应</div><ul class="dictionary-senses">${english.map(line).join("")}</ul>` : ""}${dictionary.raw_detail ? `<details><summary>词库补充资料</summary><p class="dictionary-raw">${e(dictionary.raw_detail)}</p></details>` : ""}<p class="dictionary-caption">来源：${e(source)}${dictionary.source?.version ? ` · ${e(dictionary.source.version)}` : ""}。具体用法请结合原句。</p></details>` : ""}
    ${words.length > 1 ? `<details class="dictionary-members"><summary>单独查词</summary><div class="row wrap">${words.map(word => `<button type="button" data-dictionary-member="${word.index}" data-member-length="${word[0].length}">${e(word[0])}</button>`).join("")}</div></details>` : ""}`;
}
