import { $, $$, e, toast } from "./core.js";
import { fetchVocabularyWords, libraryIsEmpty, updateWordFeedback } from "./study-api.js";
import {
  collectionSource,
  contextText,
  explanationText,
} from "./collections-store.js";
import {
  mountStudyBook,
  renderEmptyShelfSpread,
  renderPluginDisabledSpread,
} from "./study-book-shell.js";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");

function primaryMeaning(item) {
  if (item.my_meaning && item.my_meaning.trim()) {
    return { label: "我的释义", text: item.my_meaning.trim() };
  }
  const expText = explanationText(item.explanation);
  if (expText) {
    const kind = item.explanation?.kind;
    return {
      label: kind === "context" ? "语境解释" : "基础词注",
      text: expText,
    };
  }
  return null;
}

// The saved context spans whole paragraphs; the glossary quotes only the
// sentence the word was saved from, located through the anchor prefix.
function contextSentence(item) {
  const text = typeof item.context === "string" ? item.context : contextText(item.context);
  const quote = item.quote || "";
  if (!text || !quote) return text;
  const lead = (item.anchor?.prefix || "").slice(-24);
  const withLead = lead ? text.indexOf(lead + quote) : -1;
  const at = withLead >= 0 ? withLead + lead.length : text.indexOf(quote);
  if (at < 0) return contextText(item.context);
  const boundary = /[.!?。！？]["”’)]?\s|\n/g;
  let start = 0;
  for (const m of text.slice(0, at).matchAll(boundary)) start = m.index + m[0].length;
  boundary.lastIndex = at + quote.length;
  const end = boundary.exec(text);
  return text.slice(start, end ? end.index + end[0].trimEnd().length : text.length).trim();
}

export async function renderStudyVocabulary(ctx, scope) {
  if (!ctx.enabled("collections")) {
    renderPluginDisabledSpread(ctx, {
      activeTab: "vocabulary",
      kicker: "词汇",
      heading: "词句收藏已关闭",
      detail: "开启词句收藏后，阅读中主动收藏的单词与表达将整理为你的双页词汇表。",
    });
    return;
  }

  const data = await fetchVocabularyWords({ limit: 200, signal: scope.signal });
  if (scope.signal.aborted) return;

  const items = data.items;
  if (!items.length && (await libraryIsEmpty({ signal: scope.signal }))) {
    renderEmptyShelfSpread(ctx, scope, {
      activeTab: "vocabulary",
      kicker: "词汇",
      detail: "读书时收藏的单词会连同原句和出处，按字母排进这本词汇表。",
    });
    return;
  }
  if (scope.signal.aborted) return;
  let letter = "";
  let pageIndex = 0;
  const PER_SPREAD = 12;

  const shell = mountStudyBook(ctx, {
    activeTab: "vocabulary",
    bookClass: "study-book-vocabulary",
    ariaLabel: "词汇",
  });

  const renderWordEntry = (item) => {
    const meaning = primaryMeaning(item);
    const context = contextSentence(item);
    const source = collectionSource(item);

    let masteryHtml;
    if (data.understoodAvailable) {
      const understood = item.understood === true;
      // No prior feedback is not a mastery conclusion: only an explicit false is 待巩固.
      const masteryLabel = understood
        ? "✓ 已掌握"
        : item.understood === false
          ? "○ 待巩固"
          : "○ 未反馈";
      masteryHtml = `<button type="button" class="vocab-mastery-btn${understood ? " is-understood" : ""}" data-toggle-word="${e(item.id)}" aria-pressed="${understood}">${masteryLabel}</button>`;
    } else {
      masteryHtml = '<span class="vocab-mastery-unavailable" data-mastery-degraded>待后端升级</span>';
    }

    return `
      <article class="vocab-entry" data-word-id="${e(item.id)}">
        <div class="vocab-entry-head">
          <h3 class="vocab-word">${e(item.quote)}</h3>
          ${masteryHtml}
        </div>
        ${
          meaning
            ? `<p class="vocab-meaning"><span class="vocab-meaning-tag">${e(meaning.label)}</span>${e(meaning.text)}</p>`
            : '<p class="vocab-meaning study-muted">暂无释义</p>'
        }
        ${context ? `<p class="vocab-context">“${e(context)}”</p>` : ""}
        <button type="button" class="vocab-source-btn" data-jump-word="${e(item.id)}" title="${e(source)}">${e(source)}</button>
      </article>`;
  };

  const draw = () => {
    const filtered = letter
      ? items.filter((item) =>
          String(item.quote || "").trim().charAt(0).toUpperCase() === letter,
        )
      : items;
    const totalPages = Math.max(1, Math.ceil(filtered.length / PER_SPREAD));
    pageIndex = Math.min(pageIndex, totalPages - 1);
    const pageItems = filtered.slice(pageIndex * PER_SPREAD, (pageIndex + 1) * PER_SPREAD);
    const half = Math.ceil(pageItems.length / 2);
    const leftItems = pageItems.slice(0, half);
    const rightItems = pageItems.slice(half);

    const countsText = data.weekNewCountAvailable
      ? `全部 ${data.total} · 本周新增 ${data.weekNewCount}`
      : `全部 ${data.total}`;

    shell.left.innerHTML = `
      <div class="vocab-head">
        <div class="catalog-head-left">
          <h1 class="catalog-title">词汇</h1>
          <span class="vocab-head-counts" data-vocab-counts>${e(countsText)}</span>
        </div>
      </div>
      <div class="vocab-col">
        ${
          leftItems.length
            ? leftItems.map(renderWordEntry).join("")
            : `<p class="study-muted">${letter ? `暂无以 ${e(letter)} 开头的收藏词汇。` : "阅读时在词卡中点击「收藏词语」，会整理在这里。"}</p>`
        }
      </div>`;

    shell.right.innerHTML = `
      <div class="vocab-head">
        <span class="vocab-head-counts">${letter ? `筛选：${e(letter)}` : ""}</span>
      </div>
      <div class="vocab-right-grid">
        <div class="vocab-col">
          ${rightItems.map(renderWordEntry).join("")}
          <div class="catalog-footer">
            <div class="catalog-pager">
              ${totalPages > 1 ? `<button type="button" data-vocab-page="prev" ${pageIndex <= 0 ? "disabled" : ""}>上一页</button>` : ""}
              <span>${pageIndex + 1} / ${totalPages}</span>
              ${totalPages > 1 ? `<button type="button" data-vocab-page="next" ${pageIndex >= totalPages - 1 ? "disabled" : ""}>下一页</button>` : ""}
            </div>
          </div>
        </div>
        <nav class="catalog-az vocab-az" aria-label="词汇字母索引">
          ${ALPHABET.map((ch) => `<button type="button" class="${letter === ch ? "is-active" : ""}" data-vocab-az="${ch}">${ch}</button>`).join("")}
        </nav>
      </div>`;
  };

  draw();

  scope.on(shell.book, "click", async (ev) => {
    const azBtn = ev.target.closest("[data-vocab-az]");
    if (azBtn) {
      letter = letter === azBtn.dataset.vocabAz ? "" : azBtn.dataset.vocabAz;
      pageIndex = 0;
      draw();
      return;
    }
    const pBtn = ev.target.closest("[data-vocab-page]");
    if (pBtn) {
      const step = pBtn.dataset.vocabPage === "next" ? 1 : -1;
      pageIndex = Math.max(0, pageIndex + step);
      shell.turn(step, draw);
      return;
    }
    const jumpBtn = ev.target.closest("[data-jump-word]");
    if (jumpBtn) {
      const item = items.find((x) => String(x.id) === jumpBtn.dataset.jumpWord);
      if (item && item.doc_id) ctx.jump(item.doc_id, item.anchor);
      return;
    }
    const toggleBtn = ev.target.closest("[data-toggle-word]");
    if (toggleBtn && !toggleBtn.disabled) {
      const item = items.find((x) => String(x.id) === toggleBtn.dataset.toggleWord);
      if (!item || !item.doc_id || !item.anchor) return;
      const nextValue = !(item.understood === true);
      toggleBtn.disabled = true;
      try {
        await updateWordFeedback(item.doc_id, item.anchor, nextValue);
        if (scope.signal.aborted) return;
        item.understood = nextValue;
        draw();
      } catch (err) {
        if (!scope.signal.aborted) {
          toast(err.message, { error: true });
          toggleBtn.disabled = false;
        }
      }
    }
  });
}
