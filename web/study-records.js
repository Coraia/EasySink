import { $, e, errorBox } from "./core.js";
import { fetchStatsSummary, libraryIsEmpty } from "./study-api.js";
import {
  mountStudyBook,
  renderEmptyShelfSpread,
  renderPluginDisabledSpread,
} from "./study-book-shell.js";

const WEEKDAY_LABELS = ["一", "二", "三", "四", "五", "六", "日"];

function formatDuration(seconds) {
  const totalMins = Math.floor(Math.max(0, Number(seconds || 0)) / 60);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours > 0) return `${hours} 小时 ${mins} 分`;
  return `${mins} 分钟`;
}

export async function renderStudyRecords(ctx, scope) {
  if (!ctx.enabled("stats")) {
    renderPluginDisabledSpread(ctx, {
      activeTab: "records",
      kicker: "记录",
      heading: "阅读统计已关闭",
      detail: "开启阅读统计后，此处将展示本周阅读节奏与用时最长的书目。",
    });
    return;
  }

  let leftHtml;
  let retryNeeded = false;

  try {
    const res = await fetchStatsSummary({
      days: 7,
      space: "standard",
      signal: scope.signal,
    });
    if (scope.signal.aborted) return;

    if (!res.available) {
      // Honest degradation on old backend (404): never fabricate 0 minutes or fake chart.
      leftHtml = `
        <div class="study-page-kicker">阅读记录</div>
        <div class="study-upgrade-notice" data-stats-degraded>
          <strong>后端升级后可用</strong>
          <p>按自然日与按整书聚合的阅读统计需要升级到最新后端接口，当前不显示推算或虚拟的 0 分钟记录。</p>
        </div>`;
    } else {
      const summary = res.data;
      const topBooks = (summary.top_books || []).filter(book => book.seconds >= 60);
      if (
        !summary.period_seconds &&
        !topBooks.length &&
        (await libraryIsEmpty({ signal: scope.signal }))
      ) {
        renderEmptyShelfSpread(ctx, scope, {
          activeTab: "records",
          kicker: "阅读记录",
          detail: "开始读第一本书后，这里会记下每周的阅读节奏和用时最长的书。",
        });
        return;
      }
      if (scope.signal.aborted) return;
      // The API returns seven local calendar dates through today, not a calendar week.
      const today = summary.daily.at(-1);
      const weekday = today?.weekday ?? new Date(today?.date).getUTCDay();
      const daily = summary.daily.slice(-(weekday || 7));
      const weekSeconds = daily.reduce((sum, d) => sum + d.seconds, 0);
      const maxSec = Math.max(60, ...daily.map((d) => Number(d.seconds || 0)));
      const barsHtml = WEEKDAY_LABELS
        .map((label, i) => {
          const d = daily[i];
          const sec = d?.seconds || 0;
          const pct = sec > 0 ? Math.max(8, Math.round((sec / maxSec) * 100)) : 2;
          return `
            <div class="records-bar-col" title="${d ? `${e(d.date)} · ${formatDuration(sec)}` : "尚未到来"}">
              <div class="records-bar-track">
                ${d ? `<div class="records-bar-fill" style="height:${pct}%"></div>` : ""}
              </div>
              <span class="records-bar-label">${e(label)}</span>
            </div>`;
        })
        .join("");

      const topHtml = topBooks.length
        ? topBooks
            .map(
              (book, i) => `
              <div class="records-top-item">
                <div class="records-top-row">
                  <span class="catalog-entry-num">${i + 1}.</span>
                  <a class="records-top-name" href="#/read/${e(book.doc_id)}">${e(book.title)}</a>
                  <span class="catalog-entry-dots" aria-hidden="true"></span>
                  <span class="study-muted">${e(formatDuration(book.seconds))}</span>
                </div>
                ${book.quote ? `<p class="records-top-quote">“${e(book.quote)}”</p>` : ""}
              </div>`,
            )
            .join("")
        : '<p class="study-muted">开始阅读后，用时最长的书目会出现在这里。</p>';

      leftHtml = `
        <div class="study-page-kicker">阅读记录</div>
        <div class="records-total" data-records-period>本周 ${e(formatDuration(weekSeconds))}</div>
        <div class="records-bars" aria-label="本周阅读柱图">
          <div class="records-bars-grid">${barsHtml}</div>
        </div>
        <h2 class="records-top-title">用时最长</h2>
        <div class="records-top-list">${topHtml}</div>`;
    }
  } catch (err) {
    if (err?.name === "AbortError" || scope.signal.aborted) return;
    retryNeeded = true;
    leftHtml = `
      <div class="study-page-kicker">阅读记录</div>
      <div class="study-error-box" data-records-error>
        ${errorBox(err)}
        <button type="button" id="records-retry" style="margin-top:10px">重新加载</button>
      </div>`;
  }

  const rightHtml = `
    <div class="study-page-kicker">延伸书目</div>
    <div class="study-colophon-empty">
      <div class="study-colophon-rule" aria-hidden="true"></div>
      <p>随阅读积累，此处将基于你的藏书与笔记整理延伸书目。</p>
      <div class="study-colophon-rule" aria-hidden="true"></div>
    </div>`;

  const shell = mountStudyBook(ctx, {
    activeTab: "records",
    bookClass: "study-book-records",
    leftHtml,
    rightHtml,
    ariaLabel: "记录",
  });

  if (retryNeeded) {
    scope.on($("#records-retry", shell.left), "click", () => ctx.refresh());
  }
}
