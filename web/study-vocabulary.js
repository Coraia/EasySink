import { $, e, toast } from "./core.js";
import { fetchVocabularyWords, jumpToCollection, libraryIsEmpty, updateWordFeedback } from "./study-api.js";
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
import {
  contextSentence,
  highlightWordHtml,
  masteryPresentation,
  primaryMeaning as sharedPrimaryMeaning,
} from "./ui-labels.js";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
const isCompactPhone = () => window.matchMedia?.("(max-width: 959px)")?.matches ?? false;

function primaryMeaning(item) {
  if (isCompactPhone()) return sharedPrimaryMeaning(item);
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
  return item.dictionary_meaning ? { label: "本地词典", text: item.dictionary_meaning } : null;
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

  const data = await fetchVocabularyWords({ all: true, signal: scope.signal });
  if (scope.signal.aborted) return;

  const items = data.items.sort((a, b) => a.quote.localeCompare(b.quote, "en", { sensitivity: "base" }));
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
  let query = ($("#shelf-search")?.value || "").trim();
  let pendingOnly = false;
  let review = null;
  const canMark = item => data.understoodAvailable && item.doc_id && item.anchor;
  const pending = () => items.filter(item => canMark(item) && item.understood !== true);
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
    const phone = isCompactPhone();
    const mp = masteryPresentation(item.understood);

    let masteryHtml;
    if (canMark(item)) {
      const understood = item.understood === true;
      if (phone) {
        masteryHtml = review
          ? `<span class="study-muted" data-mastery="${mp.state}">${mp.label}</span>`
          : `<button type="button" class="vocab-mastery-btn is-phone-pill is-state-${mp.state}${understood ? " is-understood" : ""}" data-toggle-word="${e(item.id)}" data-mastery="${mp.state}" aria-pressed="${mp.ariaPressed}" title="${mp.title}"><span>${mp.label}</span></button>`;
      } else {
        // Desktop preserves existing #185 copy contract while adding stable data-mastery attribute.
        const masteryText = understood
          ? "已掌握"
          : item.understood === false
            ? "待巩固"
            : "未反馈";
        masteryHtml = review
          ? `<span class="study-muted" data-mastery="${mp.state}">${understood ? "✓ " : "○ "}${masteryText}</span>`
          : `<button type="button" class="vocab-mastery-btn${understood ? " is-understood" : ""}" data-toggle-word="${e(item.id)}" data-mastery="${mp.state}" aria-pressed="${understood}" title="${understood ? "标记待巩固" : "标记已掌握"}"><span class="vocab-mastery-icon" aria-hidden="true">${understood ? "✓" : ""}</span><span>${masteryText}</span></button>`;
      }
    } else if (data.understoodAvailable) {
      masteryHtml = phone ? "" : '<span class="study-muted">仅保留快照</span>';
    } else {
      masteryHtml = phone
        ? '<span class="vocab-mastery-unavailable" data-mastery-degraded>当前只读</span>'
        : '<span class="vocab-mastery-unavailable" data-mastery-degraded>待后端升级</span>';
    }

    if (phone) {
      return `
        <article class="vocab-entry${item.understood === true ? " is-mastered" : ""}" data-word-id="${e(item.id)}" data-mastery="${mp.state}">
          <div class="vocab-entry-headrow">
            <div class="vocab-entry-titleline">
              <h3 class="vocab-word">${e(item.quote)}</h3>
              ${item.phonetic ? `<span class="vocab-phonetic">/${e(item.phonetic.replace(/^[\[/]|[\]/]$/g, ""))}/</span>` : ""}
            </div>
            ${masteryHtml}
          </div>
          ${
            meaning
              ? `<p class="vocab-meaning">${meaning.label ? `<span class="vocab-meaning-tag">${e(meaning.label)}</span>` : ""}${e(meaning.text)}</p>`
              : ""
          }
          ${context ? `<p class="vocab-context">“${highlightWordHtml(context, item.quote, e)}”</p>` : ""}
          ${source ? `<div class="vocab-entry-foot"><button type="button" class="vocab-source-btn is-phone-link" data-jump-word="${e(item.id)}" title="${e(source)}">${e(source)} ›</button></div>` : ""}
        </article>`;
    }

    return `
      <article class="vocab-entry" data-word-id="${e(item.id)}" data-mastery="${mp.state}">
        <div class="vocab-entry-main">
          <div class="vocab-entry-titleline">
            <h3 class="vocab-word">${e(item.quote)}</h3>
            ${item.phonetic ? `<span class="vocab-phonetic">/${e(item.phonetic.replace(/^[\[/]|[\]/]$/g, ""))}/</span>` : ""}
          </div>
          ${
            meaning
              ? `<p class="vocab-meaning"><span class="vocab-meaning-tag">${e(meaning.label)}</span>${e(meaning.text)}</p>`
              : '<p class="vocab-meaning study-muted">暂无释义</p>'
          }
          ${context ? `<p class="vocab-context">“${e(context)}”</p>` : ""}
        </div>
        <div class="vocab-entry-side">
          ${masteryHtml}
          <button type="button" class="vocab-source-btn" data-jump-word="${e(item.id)}" title="${e(source)}">${e(source)}</button>
        </div>
      </article>`;
  };

  const draw = () => {
    if (review) {
      const current = review[0];
      const phone = isCompactPhone();
      shell.left.innerHTML = `<div class="study-page-kicker">${phone ? "语境复习" : "语境重温"}</div>
        <div class="vocab-review">${current ? renderWordEntry(current) : phone ? "本轮复习结束。" : "本轮重温结束。"}</div>
        ${
          phone
            ? `<div class="vocab-head m-review-bar">
                <button class="text-button" data-review-end>← 返回词汇</button>
                <span>还剩 ${review.length} 个</span>
              </div>
              ${
                current
                  ? `<div class="vocab-review-actions m-review-actions">
                      <button type="button" class="primary" data-feedback="true">已懂</button>
                      <button type="button" data-feedback="false">还需巩固</button>
                      <button type="button" class="text-button" data-skip>跳过</button>
                    </div>`
                  : ""
              }`
            : ""
        }`;
      shell.right.innerHTML = phone
        ? ""
        : `<div class="vocab-head">
          <button class="text-button" data-review-end>← 返回词汇表</button>
          <span>待重温 ${pending().length}</span>
        </div>
        ${current ? `<div class="vocab-review-actions">
          <p>本轮还剩 ${review.length} 条，按当前例句标记。</p>
          <button data-feedback="true">已掌握</button>
          <button data-feedback="false">待巩固</button>
          <button class="text-button" data-skip>跳过</button>
        </div>` : ""}`;
      return;
    }
    const queue = pending();
    const list = pendingOnly ? queue : items;
    const q = query.trim().toLowerCase();
    const filtered = list.filter((item) => {
      if (letter && String(item.quote || "").trim().charAt(0).toUpperCase() !== letter) {
        return false;
      }
      if (q) {
        const hay = `${item.quote || ""} ${item.my_meaning || ""} ${item.dictionary_meaning || ""} ${contextSentence(item) || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const totalPages = Math.max(1, Math.ceil(filtered.length / PER_SPREAD));
    pageIndex = Math.min(pageIndex, totalPages - 1);
    const pageItems = filtered.slice(pageIndex * PER_SPREAD, (pageIndex + 1) * PER_SPREAD);
    const half = Math.ceil(pageItems.length / 2);
    const leftItems = pageItems.slice(0, half);
    const rightItems = pageItems.slice(half);

    const countsText = data.weekNewCountAvailable
      ? `全部 ${data.total} · 本周新增 ${data.weekNewCount}`
      : `全部 ${data.total}`;

    // Phone layout: unified single-column vocabulary deck with calm header and zero duplicate counts.
    if (isCompactPhone()) {
      const hasExport = ctx.enabled("export") && items.length > 0;
      const showFilter = data.understoodAvailable && queue.length > 0 && queue.length < items.length;
      shell.left.innerHTML = `
        <div class="m-page-header">
          <div class="m-title-cluster">
            <h1 class="m-page-title">词汇</h1>
            ${
              data.weekNewCountAvailable && data.weekNewCount > 0
                ? `<span class="m-meta-hint">本周新增 ${data.weekNewCount}</span>`
                : ""
            }
          </div>
          <div class="m-page-actions">
            ${
              data.understoodAvailable && queue.length > 0
                ? `<button type="button" class="m-pill-cta" data-review-start>复习 ${queue.length} 个</button>`
                : ""
            }
            ${
              hasExport
                ? `<details class="m-more-menu">
                    <summary class="m-chip-btn" aria-label="更多词汇操作">⋯</summary>
                    <div class="m-more-popover">
                      <a class="m-more-item" href="/api/export/glossary.tsv" download="easysink-glossary.tsv" data-vocab-export="tsv">导出词汇表 (.tsv)</a>
                    </div>
                  </details>`
                : ""
            }
          </div>
        </div>
        ${
          showFilter || pendingOnly
            ? `<div class="m-control-strip">
                <div class="m-filter-pills" role="group" aria-label="词汇筛选">
                  <button type="button" class="m-pill-tab${!pendingOnly ? " is-active" : ""}" ${pendingOnly ? "data-pending" : ""}>全部 <em data-vocab-counts>${data.total}</em></button>
                  <button type="button" class="m-pill-tab${pendingOnly ? " is-active" : ""}" ${!pendingOnly ? "data-pending" : ""}>待复习 <em>${queue.length}</em></button>
                </div>
              </div>`
            : ""
        }
        ${
          filtered.length
            ? `<div class="m-vocab-list">${filtered.map(renderWordEntry).join("")}</div>`
            : `<div class="m-empty-box"><p>${q ? "没有找到匹配的生词。" : pendingOnly ? "当前没有待复习的生词。" : "阅读时点开词卡并点击「收藏」，生词会连同原句收在这里。"}</p></div>`
        }`;
      shell.right.innerHTML = "";
      return;
    }

    shell.left.innerHTML = `
      <div class="vocab-head">
        <div class="catalog-head-left">
          <h1 class="catalog-title">词汇</h1>
          <div class="vocab-head-meta">
            <span class="vocab-head-counts" data-vocab-counts>${e(countsText)}</span>
            ${
              data.understoodAvailable
                ? `<span aria-hidden="true">·</span><button type="button" class="vocab-pending-btn${pendingOnly ? " is-active" : ""}" data-pending aria-pressed="${pendingOnly}">${pendingOnly ? "返回全部 · " : ""}待重温 ${queue.length}</button>`
                : ""
            }
          </div>
        </div>
      </div>
      <div class="vocab-col">
        ${
          leftItems.length
            ? leftItems.map(renderWordEntry).join("")
            : `<p class="study-muted">${letter ? `暂无以 ${e(letter)} 开头的收藏词汇。` : pendingOnly ? "暂无待重温词汇。" : "阅读时在词卡中点击「收藏词语」，会整理在这里。"}</p>`
        }
      </div>`;

    const exportHtml =
      ctx.enabled("export") && items.length > 0
        ? `<span class="vocab-export-group"><a class="vocab-export-btn" href="/api/export/glossary.tsv" download="easysink-glossary.tsv" data-vocab-export="tsv">导出闪卡</a><a class="vocab-export-alt" href="/api/export/glossary.csv" download="easysink-glossary.csv" data-vocab-export="csv" title="导出 CSV 格式">CSV</a></span>`
        : "";
    shell.right.innerHTML = `
      <div class="vocab-head">
        <span class="vocab-head-counts">${letter ? `筛选：${e(letter)}` : pendingOnly ? "当前：待重温" : ""}</span>
        <span class="vocab-head-actions">
          ${exportHtml}
          ${
            data.understoodAvailable
              ? `<button type="button" class="vocab-review-btn" data-review-start ${queue.length ? "" : "disabled"}>语境重温</button>`
              : ""
          }
        </span>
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

  const topSearch = $("#shelf-search");
  if (topSearch) {
    scope.on(topSearch, "input", () => {
      query = topSearch.value.trim();
      pageIndex = 0;
      draw();
    });
  }

  scope.on(shell.book, "click", async (ev) => {
    if (ev.target.closest("[data-pending]")) {
      pendingOnly = !pendingOnly;
      pageIndex = 0;
      letter = "";
      draw();
      return;
    }
    if (ev.target.closest("[data-review-start]")) {
      review = pending();
      draw();
      return;
    }
    if (ev.target.closest("[data-review-end]")) {
      review = null;
      draw();
      return;
    }
    if (ev.target.closest("[data-skip]")) {
      review.shift();
      draw();
      return;
    }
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
      try {
        await jumpToCollection(ctx, jumpBtn.dataset.jumpWord, scope.signal);
      } catch (err) {
        if (!scope.signal.aborted) toast(err.message, { error: true });
      }
      return;
    }
    const toggleBtn = ev.target.closest("[data-toggle-word], [data-feedback]");
    if (toggleBtn && !toggleBtn.disabled) {
      const item = review ? review[0] : items.find(x => String(x.id) === toggleBtn.dataset.toggleWord);
      const nextValue = review ? toggleBtn.dataset.feedback === "true" : item.understood !== true;
      shell.book.inert = true;
      try {
        await updateWordFeedback(item.doc_id, item.anchor, nextValue);
        if (scope.signal.aborted) return;
        item.understood = nextValue;
        review?.shift();
        draw();
      } catch (err) {
        if (!scope.signal.aborted) toast(err.message, { error: true });
      } finally {
        shell.book.inert = false;
      }
    }
  });
}
